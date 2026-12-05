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
    PLAYER_LOCK_BUDGETS,
    PLAYER_HANDLER_TIMEOUT_MS,
    BOT_LOCK_BUDGETS,
    BOT_ACTION_BUDGET_MS,
    MANAGEMENT_LOCK_RETRIES,
    TIMER_LOCK_RETRIES,
    TIMER_EXPIRY_LOCK_RETRIES,
    TIMER_START_LOCK_MS,
    TIMER_START_BUDGET_MS,
    TIMER_EXPIRE_LOCK_MS,
    TIMER_RESTART_LOCK_MS,
    TIMER_RESTART_BUDGET_MS,
} from '../../utils/lockBudgets';
import * as gameService from '../../services/gameService';
import * as botService from '../../services/botService';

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

    test('transaction paths cover GET + compare-and-set on every optimistic-lock attempt', () => {
        // 3 attempts x (GET + CAS eval) since R18 replaced WATCH/MULTI/EXEC
        expect(GAME_TRANSACTION_REDIS_OPS).toBeGreaterThanOrEqual(6);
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

describe('R17b: player-role and bot-manage budgets', () => {
    const acquire = lockAcquireBudgetMs(MANAGEMENT_LOCK_RETRIES);

    test('player role locks cover their Redis calls', () => {
        expect(usable(PLAYER_LOCK_BUDGETS.SET_TEAM)).toBeGreaterThanOrEqual(7 * REDIS);
        expect(usable(PLAYER_LOCK_BUDGETS.SET_ROLE)).toBeGreaterThanOrEqual(8 * REDIS);
        expect(usable(PLAYER_LOCK_BUDGETS.SET_TEAM_ROLE)).toBeGreaterThanOrEqual(10 * REDIS);
    });

    test('the role handler timeout outlasts acquisition + every role lock', () => {
        for (const budget of Object.values(PLAYER_LOCK_BUDGETS)) {
            expect(PLAYER_HANDLER_TIMEOUT_MS).toBeGreaterThan(acquire + budget);
        }
        expect(PLAYER_HANDLER_TIMEOUT_MS).toBeGreaterThanOrEqual(TIMEOUTS.SOCKET_HANDLER);
    });

    test('bot locks cover their Redis calls and the bot handlers outlast them', () => {
        expect(usable(BOT_LOCK_BUDGETS.ADD)).toBeGreaterThanOrEqual(6 * REDIS);
        expect(usable(BOT_LOCK_BUDGETS.REMOVE)).toBeGreaterThanOrEqual(10 * REDIS);
        for (const budget of Object.values(BOT_LOCK_BUDGETS)) {
            // + the follow-up reads the bot handlers make after the locked call
            expect(BOT_ACTION_BUDGET_MS).toBeGreaterThan(acquire + budget + 3 * REDIS);
        }
    });

    test.each([
        [
            'addBot',
            () =>
                botService.addBot('ROOM01', {
                    team: 'red',
                    role: 'clicker',
                    strategyId: 'default',
                    skillPreset: 'intermediate',
                }),
            BOT_LOCK_BUDGETS.ADD,
        ],
        ['removeBot', () => botService.removeBot('ROOM01', 'bot-1'), BOT_LOCK_BUDGETS.REMOVE],
    ])('botService.%s passes its derived budget', async (_name, call, expected) => {
        mockWithLock.mockClear();
        await (call as () => Promise<unknown>)();
        const lockCall = mockWithLock.mock.calls.find((c: unknown[]) => String(c[0]).startsWith('bot-manage:'));
        expect(lockCall).toBeDefined();
        expect((lockCall as unknown[])[2]).toEqual({ lockTimeout: expected, maxRetries: MANAGEMENT_LOCK_RETRIES });
    });
});

describe('R17c: turn-timer lock budgets', () => {
    const TIMER_OP = TIMEOUTS.TIMER_OPERATION;

    test('timer: covers stopTimer + set', () => {
        expect(usable(TIMER_START_LOCK_MS)).toBeGreaterThanOrEqual(2 * TIMER_OP);
        expect(TIMER_START_BUDGET_MS).toBeGreaterThan(lockAcquireBudgetMs(TIMER_LOCK_RETRIES) + TIMER_START_LOCK_MS);
    });

    test('timer-expire: covers getGame + endTurn waiting for and holding the reveal lock', () => {
        expect(usable(TIMER_EXPIRE_LOCK_MS)).toBeGreaterThanOrEqual(REDIS + GAME_ACTION_BUDGETS.END_TURN);
    });

    test('timer-restart: covers getRoom + getGame + startTurnTimer, and its outer timeout covers acquisition', () => {
        expect(usable(TIMER_RESTART_LOCK_MS)).toBeGreaterThanOrEqual(2 * REDIS + TIMER_START_BUDGET_MS);
        expect(TIMER_RESTART_BUDGET_MS).toBeGreaterThan(
            lockAcquireBudgetMs(TIMER_EXPIRY_LOCK_RETRIES) + TIMER_RESTART_LOCK_MS
        );
    });
});

