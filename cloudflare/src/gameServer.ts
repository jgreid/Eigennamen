/**
 * The GameServer Durable Object (migration stage A, docs/CLOUDFLARE_MIGRATION.md):
 * one object runs the whole existing multiplayer server, the real Socket.io
 * server and the unchanged handlers and services, on the Redis emulator.
 *
 * - Every WebSocket under /socket.io/ is routed here by the Worker and handed to
 *   the engine.io adapter (server/src/edgeSocket/engine.ts).
 * - The keyspace lives in memory and is written through to this object's
 *   storage after every Redis command (redisEmulator/persistence.ts); the
 *   output gate holds replies until the writes are durable. On start the
 *   keyspace is reloaded and the R84 path re-arms running turn timers.
 * - An alarm purges expired keys (Redis's TTL expiry) while the object is up.
 *
 * WebSockets are accepted without hibernation: Socket.io keeps per-connection
 * state in memory, so the object stays resident while anyone is connected.
 */
import { DurableObject } from 'cloudflare:workers';

import { startEdgeGameServer, type EdgeGameServer } from '../../server/src/edgeSocket/gameServer';
import { flushStore, loadStore, type EntryStorage } from '../../server/src/redisEmulator/persistence';

/** How often the alarm sweeps expired keys while keys with a TTL exist. */
const PURGE_INTERVAL_MS = 60_000;

export class GameServer extends DurableObject<Record<string, unknown>> {
    private server: EdgeGameServer | null = null;

    constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
            const storage = ctx.storage as unknown as EntryStorage;
            const store = await loadStore(storage);
            this.server = startEdgeGameServer(store);
            this.server.redis.onCommand = () => void flushStore(store, storage);
            await flushStore(store, storage); // deletes for keys that expired while we were away
            await this.scheduleSweep();
        });
    }

    async fetch(request: Request): Promise<Response> {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response('Expected a WebSocket upgrade', { status: 426 });
        }
        const server = this.server;
        if (!server) return new Response('Starting', { status: 503 });

        const url = new URL(request.url);
        const pair = new WebSocketPair();
        const [client, socket] = [pair[0], pair[1]];
        socket.accept();

        const conn = server.engine.accept(
            {
                send: (data) => socket.send(data),
                close: (code, reason) => socket.close(code, reason),
            },
            {
                url: url.pathname + url.search,
                headers: Object.fromEntries(request.headers),
                secure: url.protocol === 'https:',
            },
            request.headers.get('CF-Connecting-IP') ?? '0.0.0.0'
        );
        socket.addEventListener('message', (event) => conn.onFrame(event.data));
        socket.addEventListener('close', () => conn.onWireClose());
        socket.addEventListener('error', () => conn.onWireClose());

        return new Response(null, { status: 101, webSocket: client });
    }

    async alarm(): Promise<void> {
        if (this.server) {
            this.server.redis.store.purgeExpired();
            await flushStore(this.server.redis.store, this.ctx.storage as unknown as EntryStorage);
        }
        await this.scheduleSweep();
    }

    private async scheduleSweep(): Promise<void> {
        const next = this.server?.redis.store.nextExpiry();
        if (next === null || next === undefined) return;
        await this.ctx.storage.setAlarm(Math.max(next, Date.now() + PURGE_INTERVAL_MS));
    }
}
