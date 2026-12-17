import { test } from 'vitest';
import assert from 'node:assert/strict';

import { handle, isMultiplayerPath, type Env } from '../src/index.ts';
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

test('multiplayer paths answer 503 until the room object lands', async () => {
    for (const path of ['/socket.io/?EIO=4&transport=websocket', '/api/rooms/ABCD']) {
        const env = makeEnv();
        const res = await handle(new Request(`https://e.example${path}`), env);
        assert.equal(res.status, 503, path);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.error, 'MULTIPLAYER_NOT_AVAILABLE');
        assert.deepEqual(env.assetRequests, []);
    }
    assert.ok(!isMultiplayerPath('/apiary.html'));
    assert.ok(!isMultiplayerPath('/socket.io.min.js'));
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
