/**
 * R84: turn timers survive a restart.
 *
 * The timer lives in Redis but fires from an in-process setTimeout, so a deploy
 * left live games' timers with nothing to end the turn. rearmTimersAfterRestart
 * scans `timer:*` on startup and arms a timeout for each running timer.
 */

const storage: Record<string, string> = {};
const mockRedis = {
    get: jest.fn(async (key: string) => storage[key] ?? null),
    del: jest.fn(async (key: string) => {
        delete storage[key];
        return 1;
    }),
    // Compare-and-delete expiry (atomicExpireTimer.lua) for one armed endTime.
    eval: jest.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
        const raw = storage[options.keys[0] as string];
        if (!raw) return 'GONE';
        const timer = JSON.parse(raw);
        if (timer.paused) return 'PAUSED';
        if (String(timer.endTime) !== options.arguments[0]) return 'SUPERSEDED';
        delete storage[options.keys[0] as string];
        return 'EXPIRED';
    }),
    scanIterator: jest.fn(),
};

jest.mock('../../config/redis', () => ({
    getRedis: () => mockRedis,
}));

import * as timerService from '../../services/timerService';

function storeTimer(roomCode: string, fields: Record<string, unknown>): void {
    storage[`timer:${roomCode}`] = JSON.stringify({
        roomCode,
        startTime: Date.now() - 10_000,
        duration: 60,
        instanceId: '1',
        ...fields,
    });
}

function scanReturns(...pages: string[][]): void {
    mockRedis.scanIterator.mockImplementation(async function* () {
        for (const page of pages) yield page;
    });
}

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('rearmTimersAfterRestart (R84)', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        for (const key of Object.keys(storage)) delete storage[key];
        timerService.cleanupAllTimers();
    });

    afterEach(() => {
        timerService.cleanupAllTimers();
        jest.useRealTimers();
    });

    test('arms a running timer for its remaining time and expires it through the CAD', async () => {
        const endTime = Date.now() + 5000;
        storeTimer('ROOM01', { endTime });
        scanReturns(['timer:ROOM01']);
        const onExpire = jest.fn();

        await expect(timerService.rearmTimersAfterRestart(onExpire)).resolves.toBe(1);
        expect(timerService.getActiveTimerCount()).toBe(1);

        jest.advanceTimersByTime(4999);
        await flush();
        expect(onExpire).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await flush();
        expect(onExpire).toHaveBeenCalledWith('ROOM01');
        expect(storage['timer:ROOM01']).toBeUndefined();
    });

    test('fires a timer that came due during the restart straight away', async () => {
        storeTimer('ROOM02', { endTime: Date.now() - 3000 });
        scanReturns(['timer:ROOM02']);
        const onExpire = jest.fn();

        await timerService.rearmTimersAfterRestart(onExpire);
        jest.advanceTimersByTime(0);
        await flush();

        expect(onExpire).toHaveBeenCalledWith('ROOM02');
    });

    test('leaves paused, unreadable and mismatched timers alone', async () => {
        storeTimer('PAUSED', { endTime: Date.now() + 5000, paused: true, remainingWhenPaused: 20 });
        storage['timer:BROKEN'] = '{not json';
        storeTimer('OTHER', { endTime: Date.now() + 5000, roomCode: 'ELSEWHERE' });
        scanReturns(['timer:PAUSED', 'timer:BROKEN'], ['timer:OTHER', 'timer:MISSING']);

        await expect(timerService.rearmTimersAfterRestart(jest.fn())).resolves.toBe(0);
        expect(timerService.getActiveTimerCount()).toBe(0);
        expect(storage['timer:PAUSED']).toBeDefined();
    });

    test('does not replace a timer this instance already armed', async () => {
        const onExpire = jest.fn();
        storeTimer('ROOM03', { endTime: Date.now() + 5000 });
        scanReturns(['timer:ROOM03']);
        await timerService.rearmTimersAfterRestart(onExpire);

        await expect(timerService.rearmTimersAfterRestart(onExpire)).resolves.toBe(0);
        expect(timerService.getActiveTimerCount()).toBe(1);
    });

    test('a timer extended after the re-arm is not ended by the re-armed timeout', async () => {
        const endTime = Date.now() + 1000;
        storeTimer('ROOM04', { endTime });
        scanReturns(['timer:ROOM04']);
        const onExpire = jest.fn();
        await timerService.rearmTimersAfterRestart(onExpire);

        storeTimer('ROOM04', { endTime: endTime + 30_000 });
        jest.advanceTimersByTime(1000);
        await flush();

        expect(onExpire).not.toHaveBeenCalled();
        expect(storage['timer:ROOM04']).toBeDefined();
    });

    test('never rejects when the scan fails', async () => {
        mockRedis.scanIterator.mockImplementation(async function* () {
            yield* [];
            throw new Error('redis down');
        });

        await expect(timerService.rearmTimersAfterRestart(jest.fn())).resolves.toBe(0);
    });

    test('is a no-op on a client without scanIterator', async () => {
        const original = mockRedis.scanIterator;
        (mockRedis as { scanIterator?: unknown }).scanIterator = undefined;
        try {
            await expect(timerService.rearmTimersAfterRestart(jest.fn())).resolves.toBe(0);
        } finally {
            mockRedis.scanIterator = original;
        }
    });
});
