/**
 * The game server without Node's HTTP stack: the real Socket.io server bound to
 * EdgeEngine, the unchanged socket handlers and services, and the Redis emulator
 * as the data store. The Cloudflare GameServer Durable Object starts one of
 * these and hands it each WebSocket (`engine.accept`); a test can do the same
 * with a `ws` server.
 *
 * Pass the Express app (`app.ts`) to serve the REST, admin and health routes
 * from the same process: it is wired to Socket.io exactly as `index.ts` does,
 * and the caller serves it (the Durable Object through `node:http`).
 */
import type { Application } from 'express';
import type { MemoryRedisStore } from '../redisEmulator/store';

import { Server } from 'socket.io';

import { SOCKET } from '../config/constants';
import { useRedisClient } from '../config/redis';
import { EmulatedRedisClient } from '../redisEmulator/client';
import { cleanupSocketModule, setupSocketServer } from '../socket';
import { socketServerOptions } from '../socket/serverConfig';
import { EdgeEngine } from './engine';

export interface EdgeGameServer {
    io: Server;
    engine: EdgeEngine;
    redis: EmulatedRedisClient;
}

let running: EdgeGameServer | null = null;

/** What `index.ts` hands the socket layer: the app, with its socket-count hook. */
type SocketAwareApp = Application & { updateSocketCount?: (delta: number) => void };

/** Start the server on `store` (a fresh keyspace by default). One per process/isolate. */
export function startEdgeGameServer(store?: MemoryRedisStore, app?: SocketAwareApp): EdgeGameServer {
    if (running) return running;
    const redis = new EmulatedRedisClient(store);
    useRedisClient(redis);
    const engine = new EdgeEngine({
        pingInterval: SOCKET.PING_INTERVAL_MS,
        pingTimeout: SOCKET.PING_TIMEOUT_MS,
        maxPayload: SOCKET.MAX_HTTP_BUFFER_SIZE,
    });
    const io = new Server(socketServerOptions());
    io.bind(engine as unknown as Parameters<Server['bind']>[0]);
    setupSocketServer(io, app as Parameters<typeof setupSocketServer>[1]);
    if (app) {
        app.set('io', io);
        app.set('redis', () => redis);
    }
    running = { io, engine, redis };
    return running;
}

/** Disconnect everyone and stop background work (tests; the Durable Object never stops). */
export async function stopEdgeGameServer(): Promise<void> {
    if (!running) return;
    running = null;
    await cleanupSocketModule();
    useRedisClient(null);
}
