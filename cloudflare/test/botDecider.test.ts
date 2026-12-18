import { describe, expect, it, vi } from 'vitest';

import {
    BotDecider,
    containerDecider,
    DECIDER_ENTRYPOINT,
    DECIDER_INSTANCE,
    DECIDER_NAME,
    INACTIVITY_TIMEOUT_MS,
    type DeciderNamespace,
} from '../src/botDecider';

/** A fake ctx.container whose decision service answers /health with `healthStatus`. */
function fakeContainer(healthStatus = 200) {
    const state = { running: false, healthStatus, decideStatus: 200 };
    const port = {
        fetch: vi.fn(async (input: string | Request) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.endsWith('/health')) return new Response('{}', { status: state.healthStatus });
            return new Response(JSON.stringify({ ok: true, path: new URL(url).pathname }), {
                status: state.decideStatus,
            });
        }),
    };
    const container = {
        get running() {
            return state.running;
        },
        images: { base: 'registry/eigennamen@sha256:abc' },
        start: vi.fn(() => {
            state.running = true;
        }),
        setInactivityTimeout: vi.fn(async () => undefined),
        getTcpPort: vi.fn(() => port),
    };
    return { state, port, container };
}

function fakeCtx(container: unknown) {
    const pending: Promise<unknown>[] = [];
    return {
        pending,
        ctx: {
            container,
            waitUntil: (p: Promise<unknown>) => pending.push(p),
            blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
        },
    };
}

const decideRequest = () => new Request('http://decider/decide', { method: 'POST', body: '{}' });

describe('BotDecider (R96)', () => {
    it('answers 503 while cold and starts the image wrangler built, at the configured size', async () => {
        const { container } = fakeContainer();
        const { ctx, pending } = fakeCtx(container);
        const decider = new BotDecider(ctx as unknown as DurableObjectState, {});

        const res = await decider.fetch(decideRequest());
        expect(res.status).toBe(503);
        expect(container.start).toHaveBeenCalledWith(
            expect.objectContaining({
                image: 'registry/eigennamen@sha256:abc',
                instance: DECIDER_INSTANCE,
                entrypoint: DECIDER_ENTRYPOINT,
                enableInternet: false,
                env: expect.objectContaining({ BOT_EMBEDDINGS_MAX_WORDS: '200000' }),
            })
        );
        expect(container.setInactivityTimeout).toHaveBeenCalledWith(INACTIVITY_TIMEOUT_MS);
        await Promise.all(pending);

        // Ready now: the next request is proxied to the service.
        const ok = await decider.fetch(decideRequest());
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ ok: true, path: '/decide' });
        expect(container.start).toHaveBeenCalledTimes(1);
    });

    it('starts the container once for concurrent cold requests', async () => {
        const { container } = fakeContainer();
        const { ctx, pending } = fakeCtx(container);
        const decider = new BotDecider(ctx as unknown as DurableObjectState, {});

        const answers = await Promise.all([decider.fetch(decideRequest()), decider.fetch(decideRequest())]);
        expect(answers.map((r) => r.status)).toEqual([503, 503]);
        expect(pending).toHaveLength(1);
        await Promise.all(pending);
        expect(container.start).toHaveBeenCalledTimes(1);
    });

    it('answers 503 without a container binding (local dev)', async () => {
        const { ctx } = fakeCtx(undefined);
        const decider = new BotDecider(ctx as unknown as DurableObjectState, {});
        expect((await decider.fetch(decideRequest())).status).toBe(503);
    });

    it('goes back to warming when the container stops', async () => {
        const { container, state } = fakeContainer();
        const { ctx, pending } = fakeCtx(container);
        const decider = new BotDecider(ctx as unknown as DurableObjectState, {});
        await decider.fetch(decideRequest());
        await Promise.all(pending.splice(0));

        state.running = false; // stopped after the inactivity timeout
        expect((await decider.fetch(decideRequest())).status).toBe(503);
        await Promise.all(pending);
        expect(container.start).toHaveBeenCalledTimes(2);
    });

    it('re-sets the inactivity timeout when a restarted object finds the container running', () => {
        const { container, state } = fakeContainer();
        state.running = true;
        const { ctx } = fakeCtx(container);
        new BotDecider(ctx as unknown as DurableObjectState, {});
        expect(container.setInactivityTimeout).toHaveBeenCalledWith(INACTIVITY_TIMEOUT_MS);
    });
});

describe('containerDecider', () => {
    function namespace(response: Response) {
        const fetch = vi.fn(async (_req: Request) => response);
        const ns = {
            idFromName: vi.fn((name: string) => ({ name }) as unknown as DurableObjectId),
            get: vi.fn(() => ({ fetch })),
        };
        return { ns: ns as unknown as DeciderNamespace, fetch, raw: ns };
    }

    it('posts the decision request to the shared instance and returns its answer', async () => {
        const { ns, fetch, raw } = namespace(new Response(JSON.stringify({ kind: 'reveal', index: 3 })));
        const answer = await containerDecider(ns)({ kind: 'action' } as never);
        expect(answer).toEqual({ kind: 'reveal', index: 3 });
        expect(raw.idFromName).toHaveBeenCalledWith(DECIDER_NAME);
        const sent = fetch.mock.calls[0]![0];
        expect(sent.method).toBe('POST');
        expect(new URL(sent.url).pathname).toBe('/decide');
        expect(await sent.json()).toEqual({ kind: 'action' });
    });

    it('throws on a non-2xx answer so the bot decides locally', async () => {
        const { ns } = namespace(new Response('{}', { status: 503 }));
        await expect(containerDecider(ns)({ kind: 'action' } as never)).rejects.toThrow('HTTP 503');
    });
});
