/**
 * Eigennamen's Cloudflare Worker.
 *
 * Serves the game UI (server/public/, as Workers static assets) with the same
 * security headers the Express app sets, and answers /health with the build
 * identity (version + commit) that deploy-cloudflare.yml passes with `--var`.
 *
 * With MULTIPLAYER on, everything the Fly server answers beyond static files
 * goes to the GameServer Durable Object, which runs that same server: the
 * Socket.io endpoint, the REST API, the admin dashboard and the metrics routes
 * (see isGameServerPath). With it off they answer 503 MULTIPLAYER_NOT_AVAILABLE
 * and standalone mode (game state in the URL) is fully playable.
 */

import { cacheControlFor, securityHeaders } from './headers.ts';

export { GameServer } from './gameServer.ts';
export { BotDecider } from './botDecider.ts';
import { DECIDER_NAME } from './botDecider.ts';
import { healthBody, isHealthPath } from './health.ts';

export interface Env {
    /** Static assets binding (wrangler.toml [assets]). */
    ASSETS: { fetch(request: Request): Promise<Response> };
    /** Package version, passed by the deploy workflow. */
    APP_VERSION?: string;
    /** Deployed commit, passed by the deploy workflow. */
    GIT_SHA?: string;
    /** `staging` or `production` (wrangler.toml [vars]). */
    ENVIRONMENT?: string;
    /** The GameServer Durable Object (src/gameServer.ts). */
    GAME_SERVER?: DurableObjectNamespace;
    /** The bot decision container's object (src/botDecider.ts). */
    BOT_DECIDER?: DurableObjectNamespace;
    /** "true" routes /socket.io/ to GAME_SERVER; until then multiplayer answers 503. */
    MULTIPLAYER?: string;
}

/** The Worker answers this itself (not the game server): the bot container's status. */
const BOTS_STATUS_PATH = '/health/bots';

/** All rooms share one GameServer object in stage A. */
const GAME_SERVER_NAME = 'global';

/**
 * Paths the multiplayer server answers (everything but static files and the
 * Worker's own /health, /health/live and /health/ready). `/admin.html` is
 * included so the dashboard shell is never served as a public asset: the
 * server redirects it to the password-guarded /admin (R3).
 */
export function isGameServerPath(pathname: string): boolean {
    if (isHealthPath(pathname)) return false;
    const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
    return (
        pathname.startsWith('/socket.io/') ||
        pathname === '/socket.io' ||
        under('/api') ||
        under('/admin') ||
        pathname === '/admin.html' ||
        under('/health') ||
        under('/metrics') ||
        under('/api-docs')
    );
}

function json(body: unknown, status: number, secure: boolean): Response {
    const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    for (const [k, v] of Object.entries(securityHeaders(secure))) headers.set(k, v);
    return new Response(JSON.stringify(body), { status, headers });
}

/** Copy a response, adding the security headers (asset responses are immutable). */
export function withSecurityHeaders(response: Response, secure: boolean, pathname = ''): Response {
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(securityHeaders(secure))) headers.set(k, v);
    const cacheControl = cacheControlFor(pathname, headers.get('Content-Type'));
    if (cacheControl) headers.set('Cache-Control', cacheControl);
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

export async function handle(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const secure = url.protocol === 'https:';

    if (isHealthPath(url.pathname)) {
        if (request.method !== 'GET' && request.method !== 'HEAD')
            return json({ error: 'METHOD_NOT_ALLOWED' }, 405, secure);
        return json(healthBody(url.pathname, env), 200, secure);
    }

    // The bot decision container's state (read-only; no secrets in it).
    if (url.pathname === BOTS_STATUS_PATH) {
        if (!env.BOT_DECIDER) return json({ bound: false }, 200, secure);
        try {
            const stub = env.BOT_DECIDER.get(env.BOT_DECIDER.idFromName(DECIDER_NAME));
            const res = await stub.fetch(new Request('http://decider/status'));
            return json(await res.json(), res.status, secure);
        } catch (error) {
            console.error('bot decider status failed', String(error));
            return json({ bound: true, error: 'BOT_DECIDER_UNAVAILABLE' }, 503, secure);
        }
    }

    if (isGameServerPath(url.pathname) && env.MULTIPLAYER === 'true' && env.GAME_SERVER) {
        try {
            const stub = env.GAME_SERVER.get(env.GAME_SERVER.idFromName(GAME_SERVER_NAME));
            return await stub.fetch(request);
        } catch (error) {
            // The object is restarting (a deploy, a reset after a failed storage
            // write) or overloaded. Answer like the server's own errors, retryable,
            // instead of the runtime's HTML error page; Socket.io reconnects.
            console.error('game server unavailable', String(error));
            return json(
                {
                    error: 'GAME_SERVER_UNAVAILABLE',
                    message: 'The game server is restarting. Try again in a moment.',
                    retryable: true,
                },
                503,
                secure
            );
        }
    }

    if (isGameServerPath(url.pathname)) {
        return json(
            {
                error: 'MULTIPLAYER_NOT_AVAILABLE',
                message: 'Multiplayer is not available on this deployment yet; standalone mode works.',
            },
            503,
            secure
        );
    }

    return withSecurityHeaders(await env.ASSETS.fetch(request), secure, url.pathname);
}

export default {
    fetch: handle,
};
