/**
 * The GameServer Durable Object (migration stage A, docs/CLOUDFLARE_MIGRATION.md):
 * one object runs the whole existing multiplayer server, the real Socket.io
 * server, the unchanged handlers and services, and the Express app, on the
 * Redis emulator.
 *
 * - Every WebSocket under /socket.io/ is routed here by the Worker and handed to
 *   the engine.io adapter (server/src/edgeSocket/engine.ts).
 * - Every other request the Worker routes here (REST, admin, metrics; see
 *   isGameServerPath in index.ts) goes to the Express app through `node:http`.
 *   The admin page document comes from the Worker's static assets.
 * - The keyspace lives in memory and is written through to this object's
 *   storage after every Redis command (redisEmulator/persistence.ts); the
 *   output gate holds replies until the writes are durable. On start the
 *   keyspace is reloaded and the R84 path re-arms running turn timers.
 * - An alarm wakes the object for the next key expiry (Redis's TTL) and the
 *   next turn-timer deadline, so a turn still ends on time after the runtime
 *   evicted an idle object: waking runs the constructor, whose re-arm fires
 *   the past-due timer.
 *
 * Bots get the committed default-list semantic map (bundled; the Fly image reads
 * it from disk) on top of the association table, and, where the BOT_DECIDER
 * container is bound, make their decisions there with word embeddings.
 *
 * The server modules are imported inside the constructor, not at the top of
 * the module: they create rate limiters and timers when they load, which the
 * runtime only allows inside a request (or object start), not at global scope.
 *
 * WebSockets are accepted without hibernation: Socket.io keeps per-connection
 * state in memory, so the object stays resident while anyone is connected.
 */
import { DurableObject } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import { createServer, type Server as HttpServer } from 'node:http';

import type { EdgeGameServer } from '../../server/src/edgeSocket/gameServer';
import { containerDecider, containerWaker, type DeciderNamespace } from './botDecider';
import type { EntryStorage } from '../../server/src/redisEmulator/persistence';
import type { MemoryRedisStore } from '../../server/src/redisEmulator/store';

/** Sweep at most this often while keys with a TTL exist. */
const PURGE_INTERVAL_MS = 60_000;
/** The port the Express app "listens" on: only a routing key for handleAsNodeRequest. */
const HTTP_PORT = 8080;
const TIMER_KEY_PREFIX = 'timer:';
/**
 * A turn timer whose deadline has already passed belongs to the in-process
 * timeout (or, after a restart, the re-arm in the constructor). The alarm checks
 * back this much later instead of at once: an alarm set in the past fires
 * immediately, so a timer key that outlives its deadline (its expiry callback
 * failed and the stale-timer sweep has not run yet) would otherwise spin the
 * alarm in a tight loop.
 */
export const PAST_DUE_RECHECK_MS = 5_000;

export interface GameServerEnv {
    ASSETS?: { fetch(request: Request): Promise<Response> };
    /** The embeddings decision container (botDecider.ts); absent in local dev. */
    BOT_DECIDER?: DeciderNamespace;
    /** The deploy's origin (WORKER_URL), passed by deploy-cloudflare.yml. */
    CORS_ORIGIN?: string;
    /** Players' addresses declared next to the custom-domain routes in wrangler.toml. */
    PUBLIC_ORIGINS?: string;
}

/** `https://a.example/` → `https://a.example` (a loop, not a regex: CodeQL flags `/\/+$/` as polynomial). */
function stripTrailingSlashes(origin: string): string {
    let end = origin.length;
    while (end > 0 && origin[end - 1] === '/') end--;
    return origin.slice(0, end);
}

/**
 * The origins the game server accepts: the deploy's CORS_ORIGIN plus every
 * public origin wrangler.toml declares for the environment. The custom domain
 * is then always allowed, whatever the WORKER_URL variable says (v5.12.0 went
 * out with WORKER_URL still naming workers.dev, and every socket from
 * eigennamen.tearsinrain.ai was refused as a foreign origin). Without a
 * CORS_ORIGIN (local `wrangler dev`) nothing changes, so development keeps its
 * permissive default; a wildcard stays a wildcard.
 */
export function allowedOrigins(corsOrigin: string | undefined, publicOrigins: string | undefined): string | undefined {
    if (!corsOrigin || corsOrigin.trim() === '*') return corsOrigin;
    const list = [...corsOrigin.split(','), ...(publicOrigins ?? '').split(',')]
        .map((o) => stripTrailingSlashes(o.trim()))
        .filter((o) => o.length > 0);
    return [...new Set(list)].join(',');
}

/**
 * The earliest end time of a running (not paused) turn timer in the keyspace,
 * or null. Timer values are the JSON timerService.startTimer writes.
 */
export function nextTimerDeadline(store: MemoryRedisStore): number | null {
    let next: number | null = null;
    for (const key of store.keys(`${TIMER_KEY_PREFIX}*`)) {
        let raw: string | null;
        try {
            raw = store.get(key);
        } catch {
            continue; // not a string key
        }
        if (!raw) continue;
        try {
            const timer = JSON.parse(raw) as { endTime?: unknown; paused?: unknown };
            if (timer.paused === true || typeof timer.endTime !== 'number') continue;
            if (next === null || timer.endTime < next) next = timer.endTime;
        } catch {
            // unparseable timers are the re-arm path's to report
        }
    }
    return next;
}

/**
 * When the alarm should next fire: the next turn-timer deadline, or the next
 * key expiry (but no sooner than PURGE_INTERVAL_MS from now, so a busy keyspace
 * isn't swept constantly), whichever comes first. Null when there is nothing.
 */
export function nextWake(store: MemoryRedisStore, now = Date.now()): number | null {
    const expiry = store.nextExpiry();
    const sweep = expiry === null ? null : Math.max(expiry, now + PURGE_INTERVAL_MS);
    let timer = nextTimerDeadline(store);
    if (timer !== null && timer <= now) timer = now + PAST_DUE_RECHECK_MS;
    if (sweep === null) return timer;
    if (timer === null) return sweep;
    return Math.min(sweep, timer);
}

/**
 * The request as the Express app should see it. Accept-Encoding is dropped so its
 * compression middleware leaves bodies alone: the runtime compresses responses
 * for the client itself and would otherwise treat an already-compressed body as
 * plain and encode it twice.
 */
export function forNodeServer(request: Request): Request {
    if (!request.headers.has('Accept-Encoding')) return request;
    const headers = new Headers(request.headers);
    headers.delete('Accept-Encoding');
    return new Request(request, { headers });
}

export class GameServer extends DurableObject<GameServerEnv> {
    private server: EdgeGameServer | null = null;
    private http: HttpServer | null = null;
    private alarmAt: number | null = null;
    private wakePending = false;

    constructor(ctx: DurableObjectState, env: GameServerEnv) {
        super(ctx, env);
        // Before the server modules load: they read CORS_ORIGIN when imported.
        const origins = allowedOrigins(env.CORS_ORIGIN ?? process.env.CORS_ORIGIN, env.PUBLIC_ORIGINS);
        if (origins !== undefined) process.env.CORS_ORIGIN = origins;
        void ctx.blockConcurrencyWhile(async () => {
            const [
                { startEdgeGameServer },
                { flushStore, loadStore },
                { default: app },
                { setAdminPageLoader },
                { useSemanticMaps },
                { default: defaultMap },
                { setRemoteBotDecider },
            ] = await Promise.all([
                import('../../server/src/edgeSocket/gameServer'),
                import('../../server/src/redisEmulator/persistence'),
                import('../../server/src/app'),
                import('../../server/src/routes/adminRoutes'),
                import('../../server/src/bots/semantics/selectBackend'),
                import('../../server/src/bots/data/semantic-maps/default-en.json'),
                import('../../server/src/bots/remoteDecision'),
            ]);
            // The committed default-list map, which the Fly image reads from disk.
            useSemanticMaps([defaultMap]);
            // Bot decisions with embeddings, in the container, when it is bound.
            if (env.BOT_DECIDER) {
                setRemoteBotDecider(containerDecider(env.BOT_DECIDER), containerWaker(env.BOT_DECIDER));
            }
            const storage = ctx.storage as unknown as EntryStorage;
            const store = await loadStore(storage);
            setAdminPageLoader(() => this.asset('/admin.html'));
            this.server = startEdgeGameServer(store, app);
            this.server.redis.onCommand = () => {
                void flushStore(store, storage);
                this.wakeSoon();
            };
            this.http = createServer(app);
            this.http.listen(HTTP_PORT);
            await flushStore(store, storage); // deletes for keys that expired while we were away
            await this.scheduleWake();
        });
    }

    async fetch(request: Request): Promise<Response> {
        const server = this.server;
        if (!server) return new Response('Starting', { status: 503 });
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return handleAsNodeRequest(HTTP_PORT, forNodeServer(request));
        }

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
        this.alarmAt = null;
        if (this.server) {
            const { flushStore } = await import('../../server/src/redisEmulator/persistence');
            this.server.redis.store.purgeExpired();
            await flushStore(this.server.redis.store, this.ctx.storage as unknown as EntryStorage);
        }
        // A due turn timer was already re-armed (and fired) when the object started.
        await this.scheduleWake();
    }

    /** Re-plan the alarm once per burst of commands (a game action runs a dozen). */
    private wakeSoon(): void {
        if (this.wakePending) return;
        this.wakePending = true;
        setTimeout(() => {
            this.wakePending = false;
            void this.scheduleWake();
        }, 0);
    }

    /** Move the alarm earlier when the keyspace now needs an earlier wake-up. */
    private async scheduleWake(): Promise<void> {
        const store = this.server?.redis.store;
        if (!store) return;
        const wake = nextWake(store);
        if (wake === null || (this.alarmAt !== null && this.alarmAt <= wake)) return;
        this.alarmAt = wake;
        await this.ctx.storage.setAlarm(wake);
    }

    private async asset(pathname: string): Promise<string> {
        const assets = this.env.ASSETS;
        if (!assets) throw new Error('No ASSETS binding');
        const res = await assets.fetch(new Request(`https://assets.local${pathname}`));
        if (!res.ok) throw new Error(`Asset ${pathname}: HTTP ${res.status}`);
        return res.text();
    }
}
