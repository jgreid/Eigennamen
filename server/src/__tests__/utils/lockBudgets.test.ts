/**
 * R17 / P0-3: every lock budget must cover the summed worst case of the work
 * it guards, and every outer timeout must cover lock acquisition + that lock
 * budget. Otherwise withLock (or an outer withTimeout) gives up and releases
 * while a Redis write can still commit afterwards: no broadcast, clients desync.
 */
jest.mock('../../utils/distributedLock', () => ({
    // Capture the options without running the callback, so no Redis is needed.
    withLock: jest.fn(async () => undefined),
}));
jest.mock('../../config/redis', () => ({ getRedis: jest.fn(() => ({})) }));

import { withLock } from '../../utils/distributedLock';
import { TIMEOUTS } from '../../utils/timeout';
import {
    GAME_LOCK_BUDGETS,
    GAME_LOCK_RETRIES,
    GAME_ACTION_BUDGETS,
    GAME_HANDLER_TIMEOUT_MS,
    GAME_TRANSACTION_REDIS_OPS,
    lockAcquireBudgetMs,
} from '../../utils/lockBudgets';
import * as gameService from '../../services/gameService';

const mockWithLock = withLock as unknown as jest.Mock;
const WITH_LOCK_MARGIN = 500;
const REDIS = TIMEOUTS.REDIS_OPERATION;

/** Usable time inside a lock: withLock stops waiting 500ms before the TTL. */
const usable = (lockTimeout: number): number => lockTimeout - WITH_LOCK_MARGIN;

describe('lock budget arithmetic', () => {
    test('single-script writes cover one Lua eval', () => {
        expect(usable(GAME_LOCK_BUDGETS.SINGLE_SCRIPT)).toBeGreaterThanOrEqual(REDIS);
    });

    test('submitClue covers getGame + one Lua eval', () => {
        expect(usable(GAME_LOCK_BUDGETS.CLUE)).toBeGreaterThanOrEqual(2 * REDIS);
    });

    test('transaction paths cover WATCH+GET+TTL+EXEC on every optimistic-lock attempt', () => {
        expect(GAME_TRANSACTION_REDIS_OPS).toBeGreaterThanOrEqual(12);
        expect(usable(GAME_LOCK_BUDGETS.TRANSACTION)).toBeGreaterThanOrEqual(GAME_TRANSACTION_REDIS_OPS * REDIS);
    });

    test('createGame / startNextRound cover four Redis calls', () => {
        expect(usable(GAME_LOCK_BUDGETS.CREATE)).toBeGreaterThanOrEqual(4 * REDIS);
    });

    test('outer apply* timeouts cover lock acquisition plus the lock budget', () => {
        const acquire = lockAcquireBudgetMs(GAME_LOCK_RETRIES.WRITE);
        expect(GAME_ACTION_BUDGETS.REVEAL).toBeGreaterThan(acquire + GAME_LOCK_BUDGETS.SINGLE_SCRIPT);
        expect(GAME_ACTION_BUDGETS.END_TURN).toBeGreaterThan(acquire + GAME_LOCK_BUDGETS.SINGLE_SCRIPT);
        expect(GAME_ACTION_BUDGETS.CLUE).toBeGreaterThan(acquire + GAME_LOCK_BUDGETS.CLUE);
        expect(GAME_ACTION_BUDGETS.START).toBeGreaterThan(
            lockAcquireBudgetMs(GAME_LOCK_RETRIES.CREATE) + GAME_LOCK_BUDGETS.CREATE
        );
    });

    test('game/host handler timeout outlasts every locked game write', () => {
        const acquire = lockAcquireBudgetMs(GAME_LOCK_RETRIES.WRITE);
        expect(GAME_HANDLER_TIMEOUT_MS).toBeGreaterThan(acquire + GAME_LOCK_BUDGETS.TRANSACTION);
        for (const budget of Object.values(GAME_ACTION_BUDGETS)) {
            expect(GAME_HANDLER_TIMEOUT_MS).toBeGreaterThan(budget);
        }
        expect(GAME_HANDLER_TIMEOUT_MS).toBeGreaterThanOrEqual(TIMEOUTS.SOCKET_HANDLER);
    });
});

describe('gameService passes the derived budgets at each lock site', () => {
    const optionsFor = (prefix: string): { lockTimeout: number; maxRetries: number } => {
        const call = mockWithLock.mock.calls.find((c: unknown[]) => String(c[0]).startsWith(prefix));
        expect(call).toBeDefined();
        return (call as unknown[])[2] as { lockTimeout: number; maxRetries: number };
    };

    beforeEach(() => mockWithLock.mockClear());

    test.each([
        ['revealCard', () => gameService.revealCard('ROOM01', 0, 'n', 'red'), GAME_LOCK_BUDGETS.SINGLE_SCRIPT],
        ['endTurn', () => gameService.endTurn('ROOM01', 'n', 'red'), GAME_LOCK_BUDGETS.SINGLE_SCRIPT],
        ['submitClue', () => gameService.submitClue('ROOM01', 'red', 'WORD', 2, 'n'), GAME_LOCK_BUDGETS.CLUE],
        ['forfeitGame', () => gameService.forfeitGame('ROOM01', 'red'), GAME_LOCK_BUDGETS.TRANSACTION],
        ['abandonGame', () => gameService.abandonGame('ROOM01'), GAME_LOCK_BUDGETS.TRANSACTION],
        ['pauseGame', () => gameService.pauseGame('ROOM01'), GAME_LOCK_BUDGETS.TRANSACTION],
        ['resumeGame', () => gameService.resumeGame('ROOM01'), GAME_LOCK_BUDGETS.TRANSACTION],
        ['createGame', () => gameService.createGame('ROOM01'), GAME_LOCK_BUDGETS.CREATE],
    ])('%s', async (_name, call, expected) => {
        await (call as () => Promise<unknown>)();
        const prefix = _name === 'createGame' ? 'game-create:' : 'reveal:';
        expect(optionsFor(prefix).lockTimeout).toBe(expected);
    });
});
