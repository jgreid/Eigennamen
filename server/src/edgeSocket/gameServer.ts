/**
 * The game server without Node's HTTP stack: the real Socket.io server bound to
 * EdgeEngine, the unchanged socket handlers and services, and the Redis emulator
 * as the data store. The Cloudflare GameServer Durable Object starts one of
 * these and hands it each WebSocket (`engine.accept`); a test can do the same
 * with a `ws` server.
 */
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

/** Start the server on `store` (a fresh keyspace by default). One per process/isolate. */
export function startEdgeGameServer(store?: MemoryRedisStore): EdgeGameServer {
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
    setupSocketServer(io);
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
