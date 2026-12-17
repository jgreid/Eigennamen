/**
 * Eigennamen's Cloudflare Worker (migration phase 1).
 *
 * Serves the game UI (server/public/, as Workers static assets) with the same
 * security headers the Express app sets, and answers /health with the build
 * identity (version + commit) that deploy-cloudflare.yml passes with `--var`.
 *
 * Multiplayer is not wired up yet: the room Durable Object arrives in phase 2
 * and the WebSocket transport in phase 4 (docs/CLOUDFLARE_MIGRATION.md). Until
 * then /socket.io/* and /api/* answer 503 with MULTIPLAYER_NOT_AVAILABLE, and
 * standalone mode (game state in the URL) is fully playable.
 */

import { securityHeaders } from './headers.ts';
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
}

/** Paths the Fly server answers that this Worker does not serve yet. */
export function isMultiplayerPath(pathname: string): boolean {
    return pathname.startsWith('/socket.io/') || pathname === '/socket.io' || pathname.startsWith('/api/');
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
export function withSecurityHeaders(response: Response, secure: boolean): Response {
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(securityHeaders(secure))) headers.set(k, v);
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

    if (isMultiplayerPath(url.pathname)) {
        return json(
            {
                error: 'MULTIPLAYER_NOT_AVAILABLE',
                message: 'Multiplayer is not available on this deployment yet; standalone mode works.',
            },
            503,
            secure
        );
    }

    return withSecurityHeaders(await env.ASSETS.fetch(request), secure);
}

export default {
    fetch: handle,
};
