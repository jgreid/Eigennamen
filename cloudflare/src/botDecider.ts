/**
 * The bot decision container (migration R96): the server's Docker image, with
 * the word-embedding vectors baked in as on Fly, running the decision service
 * (server/src/bots/deciderServer.ts) instead of the game server. The GameServer
 * object sends it each bot decision (remoteDecision.ts); bots there then play
 * with embeddings, and fall back to the bundled map and table whenever the
 * container is cold, slow or down.
 *
 * Uses the `durable_object` scheduling policy: this object starts the image
 * wrangler built (`ctx.container.images.base`) at a size it picks. One instance
 * serves every room. Cloudflare stops the container INACTIVITY_TIMEOUT_MS after
 * the last decision, so it only costs while bots are playing.
 *
 * A cold container takes a while to load the vectors, longer than a bot waits
 * for an answer. So a request that finds it cold starts it in the background and
 * answers 503 at once (the bot decides locally); requests go through once the
 * service's /health reports ready.
 */
import { DurableObject } from 'cloudflare:workers';

import type { DecisionRequest } from '../../server/src/bots/remoteDecision';

export const DECIDER_PORT = 8080;
const STATS_KEY = 'stats';
/** All rooms share one decider instance. */
export const DECIDER_NAME = 'decider';
export const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
/** standard-1: 4 GiB, ½ vCPU. The wide vectors need ~550 MB resident; basic (1 GiB) is too tight with Node. */
export const DECIDER_INSTANCE = 'standard-1';
/** Readiness polling: loading ~140k vectors takes tens of seconds on half a vCPU. */
const READY_ATTEMPTS = 300;
const READY_INTERVAL_MS = 1000;

/** As fly.toml: the wide artifact is ~140k vectors, over the loader's 50k default. */
export const DECIDER_ENV: Record<string, string> = {
    PORT: String(DECIDER_PORT),
    NODE_ENV: 'production',
    LOG_FORMAT: 'json',
    BOT_EMBEDDINGS_MAX_WORDS: '200000',
};
export const DECIDER_ENTRYPOINT = ['node', 'dist/bots/deciderServer.js'];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What GET /status reports (the Worker serves it at /health/bots). */
export interface DeciderStatus {
    bound: boolean;
    running: boolean;
    ready: boolean;
    warming: boolean;
    starts: number;
    lastStartAt: string | null;
    lastReadyAt: string | null;
    /** How long the last start took to pass the readiness check. */
    lastWarmMs: number | null;
    lastError: string | null;
    lastErrorAt: string | null;
    decisions: number;
    /** Requests answered 503 because the container was cold or warming. */
    coldAnswers: number;
    failures: number;
}

export class BotDecider extends DurableObject<object> {
    private ready = false;
    private starting: Promise<void> | undefined;
    private stats = {
        starts: 0,
        lastStartAt: null as number | null,
        lastReadyAt: null as number | null,
        lastWarmMs: null as number | null,
        lastError: null as string | null,
        lastErrorAt: null as number | null,
        decisions: 0,
        coldAnswers: 0,
        failures: 0,
    };

    constructor(ctx: DurableObjectState, env: object) {
        super(ctx, env);
        const container = ctx.container;
        void ctx.blockConcurrencyWhile(async () => {
            // The counters survive eviction, so /health/bots still explains a
            // game that ended a while ago.
            const saved = await ctx.storage?.get<typeof this.stats>(STATS_KEY);
            if (saved) this.stats = { ...this.stats, ...saved };
            // A restarted object (a deploy) starts without a timeout: set it again.
            if (container?.running) await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        });
    }

    private saveStats(): void {
        void this.ctx.storage?.put(STATS_KEY, this.stats)?.catch(() => undefined);
    }

    override async fetch(request: Request): Promise<Response> {
        const container = this.ctx.container;
        const url = new URL(request.url);
        if (url.pathname === '/status') {
            return Response.json(this.status(container));
        }
        if (!container) return unavailable('no container bound');
        if (url.pathname === '/wake') {
            // Answers whether decisions are ready now, starting the container if not; it never
            // counts as a cold answer, so the status page still measures real bot traffic.
            const ready = this.ready && container.running;
            if (!ready) {
                this.ready = false;
                this.warm(container);
            }
            return Response.json({ ready });
        }
        if (!this.ready || !container.running) {
            this.ready = false;
            this.stats.coldAnswers++;
            this.saveStats();
            this.warm(container);
            return unavailable('warming up');
        }
        url.protocol = 'http:';
        url.host = 'container';
        const forwarded = new Request(url, request);
        forwarded.headers.delete('host');
        try {
            const res = await container.getTcpPort(DECIDER_PORT).fetch(forwarded);
            if (res.ok) {
                this.stats.decisions++;
                this.saveStats();
            } else this.recordError(`decision answered HTTP ${res.status}`);
            return res;
        } catch (error) {
            // The container went away under us: the next request starts it again.
            this.ready = false;
            this.recordError(`unreachable: ${String(error)}`);
            console.warn('bot decider unreachable', String(error));
            return unavailable('unreachable');
        }
    }

    private recordError(message: string): void {
        this.stats.failures++;
        this.stats.lastError = message;
        this.stats.lastErrorAt = Date.now();
        this.saveStats();
    }

    private status(container: Container | undefined): DeciderStatus {
        const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
        const st = this.stats;
        return {
            bound: Boolean(container),
            running: Boolean(container?.running),
            ready: this.ready && Boolean(container?.running),
            warming: this.starting !== undefined,
            starts: st.starts,
            lastStartAt: iso(st.lastStartAt),
            lastReadyAt: iso(st.lastReadyAt),
            lastWarmMs: st.lastWarmMs,
            lastError: st.lastError,
            lastErrorAt: iso(st.lastErrorAt),
            decisions: st.decisions,
            coldAnswers: st.coldAnswers,
            failures: st.failures,
        };
    }

    /** Start the container (if needed) and poll until it reports ready; shared by concurrent requests. */
    private warm(container: Container): void {
        if (this.starting) return;
        const begun = Date.now();
        this.stats.lastStartAt = begun;
        this.saveStats();
        this.starting = this.startAndWaitUntilReady(container)
            .then(() => {
                this.ready = true;
                this.stats.lastReadyAt = Date.now();
                this.stats.lastWarmMs = Date.now() - begun;
                this.saveStats();
                console.log(`bot decider ready after ${Date.now() - begun}ms`);
            })
            .catch((error: unknown) => {
                const cause =
                    error instanceof Error && error.cause !== undefined ? `; cause: ${String(error.cause)}` : '';
                this.recordError(`start failed: ${String(error)}${cause}`);
                console.warn('bot decider failed to start', String(error) + cause);
            })
            .finally(() => {
                this.starting = undefined;
            });
        this.ctx.waitUntil(this.starting);
    }

    private async startAndWaitUntilReady(container: Container): Promise<void> {
        if (!container.running) {
            this.stats.starts++;
            container.start({
                image: container.images.base,
                instance: DECIDER_INSTANCE,
                // The image carries its vectors; nothing to download at runtime.
                enableInternet: false,
                env: DECIDER_ENV,
                entrypoint: DECIDER_ENTRYPOINT,
            });
        }
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        const port = container.getTcpPort(DECIDER_PORT);
        let lastError: unknown;
        for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
            try {
                const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
                await res.body?.cancel();
                if (res.ok) return;
                lastError = new Error(`health answered ${res.status}`);
            } catch (error) {
                lastError = error;
            }
            if (!container.running) break;
            await sleep(READY_INTERVAL_MS);
        }
        throw new Error('decider did not become ready', { cause: lastError });
    }
}

function unavailable(reason: string): Response {
    return new Response(JSON.stringify({ error: reason }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
    });
}

/** What GameServer needs from the binding: a stub that can fetch. */
export interface DeciderNamespace {
    idFromName(name: string): DurableObjectId;
    get(id: DurableObjectId): { fetch(request: Request): Promise<Response> };
}

/** The remote decider GameServer installs: POST the request to the container. */
export function containerDecider(ns: DeciderNamespace): (request: DecisionRequest) => Promise<unknown> {
    return async (request) => {
        const stub = ns.get(ns.idFromName(DECIDER_NAME));
        const res = await stub.fetch(
            new Request('http://decider/decide', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(request),
            })
        );
        if (!res.ok) throw new Error(`decider answered HTTP ${res.status}`);
        return res.json();
    };
}

/** Starts the container if it is asleep; resolves true when decisions are ready now. */
export function containerWaker(ns: DeciderNamespace): () => Promise<boolean> {
    return async () => {
        const stub = ns.get(ns.idFromName(DECIDER_NAME));
        const res = await stub.fetch(new Request('http://decider/wake', { method: 'POST' }));
        if (!res.ok) throw new Error(`decider wake answered HTTP ${res.status}`);
        const body = (await res.json()) as { ready?: unknown };
        return body.ready === true;
    };
}
