import { test } from 'vitest';
import assert from 'node:assert/strict';

import { handle, isGameServerPath, type Env } from '../src/index.ts';
import { contentSecurityPolicy } from '../src/headers.ts';
import { healthBody, isHealthPath } from '../src/health.ts';

function makeEnv(overrides: Partial<Env> = {}): Env & { assetRequests: string[] } {
    const assetRequests: string[] = [];
    return {
        assetRequests,
        ASSETS: {
            async fetch(request: Request): Promise<Response> {
                assetRequests.push(new URL(request.url).pathname);
                return new Response('<!doctype html>', {
                    status: 200,
                    headers: { 'Content-Type': 'text/html', ETag: '"abc"' },
                });
            },
        },
        ...overrides,
    };
}

test('/health reports the deployed version and commit', async () => {
    const env = makeEnv({
        APP_VERSION: '5.11.0',
        GIT_SHA: 'abc1234',
        ENVIRONMENT: 'staging',
    });
    const res = await handle(new Request('https://eigennamen.example/health'), env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'ok');
    assert.equal(body.version, '5.11.0');
    assert.equal(body.sha, 'abc1234');
    assert.equal(body.environment, 'staging');
    assert.equal(body.runtime, 'cloudflare');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(env.assetRequests, []);
});

test('/health falls back to dev / unknown when deployed without --var', () => {
    const body = healthBody('/health', {}, new Date('2026-12-17T00:00:00Z'));
    assert.equal(body.version, 'dev');
    assert.equal(body.sha, 'unknown');
    assert.equal(body.environment, 'local');
    assert.equal(body.timestamp, '2026-12-17T00:00:00.000Z');
});

test('/health/live and /health/ready keep the Fly status words', () => {
    assert.equal(healthBody('/health/live', {}).status, 'live');
    assert.equal(healthBody('/health/ready', {}).status, 'ready');
    assert.ok(isHealthPath('/health/ready'));
    assert.ok(!isHealthPath('/health/metrics'));
});

test('/health rejects writes', async () => {
    const res = await handle(new Request('https://e.example/health', { method: 'POST' }), makeEnv());
    assert.equal(res.status, 405);
});

test('multiplayer paths answer 503 while MULTIPLAYER is off', async () => {
    for (const path of ['/socket.io/?EIO=4&transport=websocket', '/api/rooms/ABCD', '/admin', '/admin.html']) {
        const env = makeEnv();
        const res = await handle(new Request(`https://e.example${path}`), env);
        assert.equal(res.status, 503, path);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.error, 'MULTIPLAYER_NOT_AVAILABLE');
        assert.deepEqual(env.assetRequests, []);
    }
    assert.ok(!isGameServerPath('/apiary.html'));
    assert.ok(!isGameServerPath('/socket.io.min.js'));
    assert.ok(!isGameServerPath('/administrator.png'));
    assert.ok(!isGameServerPath('/health'));
    assert.ok(isGameServerPath('/health/metrics/prometheus'));
});

test('assets are served with the production security headers', async () => {
    const env = makeEnv();
    const res = await handle(new Request('https://e.example/index.html'), env);
    assert.equal(res.status, 200);
    assert.deepEqual(env.assetRequests, ['/index.html']);
    assert.equal(res.headers.get('ETag'), '"abc"');
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /connect-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.match(csp, /upgrade-insecure-requests/);
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.match(res.headers.get('Strict-Transport-Security') ?? '', /max-age=31536000/);
});

test('plain-http local dev gets no HSTS and no request upgrade', async () => {
    const res = await handle(new Request('http://127.0.0.1:8787/'), makeEnv());
    assert.equal(res.headers.get('Strict-Transport-Security'), null);
    assert.doesNotMatch(contentSecurityPolicy(false), /upgrade-insecure-requests/);
});

test('assets get the Permissions-Policy and Express cache rules', async () => {
    const html = await handle(new Request('https://eigennamen.example/'), makeEnv());
    assert.equal(html.headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=(), payment=()');
    assert.equal(html.headers.get('Cache-Control'), 'no-cache');

    const swEnv = makeEnv({
        ASSETS: {
            fetch: async () =>
                new Response('self.x=1', {
                    headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'max-age=60' },
                }),
        },
    });
    const sw = await handle(new Request('https://eigennamen.example/service-worker.js'), swEnv);
    assert.equal(sw.headers.get('Cache-Control'), 'no-cache, no-store, must-revalidate');
    const js = await handle(new Request('https://eigennamen.example/js/app.js'), swEnv);
    assert.equal(js.headers.get('Cache-Control'), 'max-age=60');
});

test('/socket.io/ goes to the GameServer object only when MULTIPLAYER is on', async () => {
    const forwarded: string[] = [];
    const namespace = {
        idFromName: (name: string) => ({ name }),
        get: (id: { name: string }) => ({
            fetch: async (request: Request) => {
                forwarded.push(`${id.name} ${new URL(request.url).pathname}`);
                return new Response('from object', { status: 200 });
            },
        }),
    } as unknown as DurableObjectNamespace;
    const req = () => new Request('https://eigennamen.example/socket.io/?EIO=4&transport=websocket');

    const off = await handle(req(), makeEnv({ GAME_SERVER: namespace, MULTIPLAYER: 'false' }));
    assert.equal(off.status, 503);
    const on = await handle(req(), makeEnv({ GAME_SERVER: namespace, MULTIPLAYER: 'true' }));
    assert.equal(await on.text(), 'from object');
    assert.deepEqual(forwarded, ['global /socket.io/']);
    // The REST, admin and metrics routes go to the same object.
    for (const path of [
        '/api/rooms',
        '/admin',
        '/admin/api/stats',
        '/admin.html',
        '/health/metrics',
        '/metrics',
        '/api-docs/',
    ]) {
        const res = await handle(
            new Request(`https://eigennamen.example${path}`),
            makeEnv({ GAME_SERVER: namespace, MULTIPLAYER: 'true' })
        );
        assert.equal(await res.text(), 'from object', path);
    }
    // The Worker keeps answering its own health probes.
    const health = await handle(
        new Request('https://eigennamen.example/health/ready'),
        makeEnv({ GAME_SERVER: namespace, MULTIPLAYER: 'true' })
    );
    assert.equal(((await health.json()) as { runtime: string }).runtime, 'cloudflare');
});

test('/health/bots is answered from the bot decider object, whatever MULTIPLAYER says', async () => {
    const seen: string[] = [];
    const namespace = {
        idFromName: (name: string) => name,
        get: () => ({
            async fetch(request: Request): Promise<Response> {
                seen.push(new URL(request.url).pathname);
                return Response.json({ bound: true, ready: false });
            },
        }),
    } as unknown as DurableObjectNamespace;
    const res = await handle(
        new Request('https://e.example/health/bots'),
        makeEnv({ BOT_DECIDER: namespace, MULTIPLAYER: 'false' })
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { bound: true, ready: false });
    assert.deepEqual(seen, ['/status']);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');

    const unbound = await handle(new Request('https://e.example/health/bots'), makeEnv());
    assert.deepEqual(await unbound.json(), { bound: false });
});

test('an unreachable game server answers a retryable JSON 503, not the runtime error page', async () => {
    const throwing = {
        idFromName: (name: string) => name,
        get: () => ({
            fetch: async () => {
                throw new Error('Durable Object reset because its code was updated.');
            },
        }),
    } as unknown as DurableObjectNamespace;
    const res = await handle(
        new Request('https://e.example/api/rooms/ABCDEF/exists'),
        makeEnv({ GAME_SERVER: throwing, MULTIPLAYER: 'true' })
    );
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');
    const body = (await res.json()) as { error: string; retryable: boolean };
    assert.equal(body.error, 'GAME_SERVER_UNAVAILABLE');
    assert.equal(body.retryable, true);

    const bots = await handle(new Request('https://e.example/health/bots'), makeEnv({ BOT_DECIDER: throwing }));
    assert.equal(bots.status, 503);
    assert.equal(((await bots.json()) as { error: string }).error, 'BOT_DECIDER_UNAVAILABLE');
});

test('the entry module exports only functions, classes and the handler (workerd refuses anything else)', async () => {
    const entry = await import('../src/index.ts');
    for (const [name, value] of Object.entries(entry)) {
        if (name === 'default') continue;
        assert.equal(typeof value, 'function', `export ${name} must be a function or class`);
    }
});
