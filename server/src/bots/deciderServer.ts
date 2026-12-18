/**
 * The bot decision service (Cloudflare migration R96): an HTTP front for
 * `decideLocally`, run in a container next to the GameServer Durable Object so
 * bots there play with word embeddings (see remoteDecision.ts). It needs no
 * Redis and no game state of its own: each request carries everything.
 *
 *   GET  /health  → 200 {ready} once the semantic backend is warm, 503 before
 *   POST /decide  → the DecisionRequest's answer: a BotAction or suggestions
 *
 * The vectors are the ones the Docker image bakes (auto-detected, as on Fly).
 * Started by the image with `node dist/bots/deciderServer.js`; PORT defaults to
 * 8080.
 */
import http from 'http';

import logger from '../utils/logger';
import { getSemanticBackend, warmSemanticBackend } from './semantics/selectBackend';
import { decideLocally, type DecisionRequest } from './remoteDecision';

/** Requests carry one game state: a few KB. Anything far beyond is not ours. */
const MAX_BODY_BYTES = 1024 * 1024;

function isDecisionRequest(value: unknown): value is DecisionRequest {
    if (typeof value !== 'object' || value === null) return false;
    const v = value as Record<string, unknown>;
    if (v.kind === 'action') {
        return (
            typeof v.game === 'object' &&
            v.game !== null &&
            typeof v.seat === 'object' &&
            v.seat !== null &&
            typeof v.strategyId === 'string' &&
            typeof v.skillPreset === 'string' &&
            typeof v.seed === 'number' &&
            typeof v.gameMode === 'string'
        );
    }
    if (v.kind === 'suggest') {
        return typeof v.view === 'object' && v.view !== null && typeof v.seed === 'number' && typeof v.max === 'number';
    }
    return false;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

export interface DeciderServerState {
    ready: boolean;
}

/** The request handler, separate from listen() so tests can drive it. */
export function createDeciderServer(state: DeciderServerState = { ready: true }): http.Server {
    return http.createServer((req, res) => {
        void (async () => {
            if (req.method === 'GET' && req.url === '/health') {
                send(res, state.ready ? 200 : 503, { ready: state.ready, backend: getSemanticBackend().id });
                return;
            }
            if (req.method !== 'POST' || req.url !== '/decide') {
                send(res, 404, { error: 'NOT_FOUND' });
                return;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(await readBody(req));
            } catch {
                send(res, 400, { error: 'BAD_REQUEST' });
                return;
            }
            if (!isDecisionRequest(parsed)) {
                send(res, 400, { error: 'BAD_REQUEST' });
                return;
            }
            try {
                send(res, 200, await decideLocally(parsed));
            } catch (err) {
                logger.error('Bot decision failed', { error: err instanceof Error ? err.message : String(err) });
                send(res, 500, { error: 'DECISION_FAILED' });
            }
        })();
    });
}

/** Warm the vectors, then serve. */
export async function startDeciderServer(port = Number(process.env.PORT) || 8080): Promise<http.Server> {
    const state: DeciderServerState = { ready: false };
    const server = createDeciderServer(state);
    await new Promise<void>((resolve) => server.listen(port, resolve));
    logger.info(`Bot decision service listening on :${port}; warming the semantic backend`);
    await warmSemanticBackend();
    state.ready = true;
    logger.info(`Bot decision service ready (backend: ${getSemanticBackend().id})`);
    return server;
}

if (require.main === module) {
    startDeciderServer().catch((err: unknown) => {
        logger.error('Bot decision service failed to start', {
            error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
    });
}
