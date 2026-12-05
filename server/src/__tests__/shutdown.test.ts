/**
 * Graceful shutdown (src/shutdown.ts, extracted from index.ts).
 * R81: the force-exit timer must exist before any cleanup step runs, so a
 * throwing or hanging step can't leave the process up until Fly's SIGKILL.
 */

jest.mock('../utils/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
}));

import { createShutdownHandler, FORCE_EXIT_MS } from '../shutdown';

function makeDeps(overrides: Partial<Parameters<typeof createShutdownHandler>[0]> = {}) {
    let closeCb: (() => void) | undefined;
    const deps = {
        server: {
            close: jest.fn((cb?: () => void) => {
                closeCb = cb;
                return undefined as never;
            }),
            closeAllConnections: jest.fn(),
        },
        stopMemoryMonitoring: jest.fn(),
        cleanupAllTimers: jest.fn(),
        cleanupSocketModule: jest.fn().mockResolvedValue(undefined),
        disconnectRedis: jest.fn().mockResolvedValue(undefined),
        exit: jest.fn(),
        ...overrides,
    };
    return { deps, fireClose: () => closeCb?.() };
}

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('createShutdownHandler', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('clean path: closes the server, disconnects Redis, exits 0', async () => {
        const { deps, fireClose } = makeDeps();
        const shutdown = createShutdownHandler(deps);

        await shutdown('SIGTERM');
        expect(deps.cleanupAllTimers).toHaveBeenCalled();
        expect(deps.cleanupSocketModule).toHaveBeenCalled();
        expect(deps.server.close).toHaveBeenCalled();
        expect(deps.server.closeAllConnections).toHaveBeenCalled();

        fireClose();
        await flush();
        expect(deps.disconnectRedis).toHaveBeenCalled();
        expect(deps.exit).toHaveBeenCalledWith(0);

        // The force-exit timer was cleared: it never fires a second exit.
        jest.advanceTimersByTime(FORCE_EXIT_MS + 1);
        expect(deps.exit).toHaveBeenCalledTimes(1);
    });

    test('a throwing socket cleanup still closes the server and exits (R81)', async () => {
        const { deps, fireClose } = makeDeps({
            cleanupSocketModule: jest.fn().mockRejectedValue(new Error('io blew up')),
        });
        const shutdown = createShutdownHandler(deps);

        await expect(shutdown('UNCAUGHT_EXCEPTION')).resolves.toBeUndefined();
        expect(deps.server.close).toHaveBeenCalled();
        fireClose();
        await flush();
        expect(deps.exit).toHaveBeenCalledWith(0);
    });

    test('a hanging cleanup step is cut off by the force-exit timer (R81)', async () => {
        const { deps } = makeDeps({ cleanupSocketModule: jest.fn(() => new Promise<void>(() => {})) });
        const shutdown = createShutdownHandler(deps);

        void shutdown('SIGTERM');
        await flush();
        expect(deps.exit).not.toHaveBeenCalled();

        jest.advanceTimersByTime(FORCE_EXIT_MS);
        expect(deps.exit).toHaveBeenCalledWith(1);
    });

    test('a hanging Redis disconnect still exits after its own budget', async () => {
        const { deps, fireClose } = makeDeps({ disconnectRedis: jest.fn(() => new Promise<void>(() => {})) });
        const shutdown = createShutdownHandler(deps);

        await shutdown('SIGTERM');
        fireClose();
        jest.advanceTimersByTime(3000);
        await flush();
        expect(deps.exit).toHaveBeenCalledWith(0);
    });

    test('duplicate signals run the cleanup once', async () => {
        const { deps } = makeDeps();
        const shutdown = createShutdownHandler(deps);

        await shutdown('SIGTERM');
        await shutdown('SIGINT');
        expect(deps.cleanupSocketModule).toHaveBeenCalledTimes(1);
        expect(deps.server.close).toHaveBeenCalledTimes(1);
    });
});
