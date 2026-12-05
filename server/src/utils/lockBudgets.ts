/**
 * Lock and outer-timeout budgets derived from the inner operations they guard
 * (HARDENING P0-3 invariant, REVIEW_2026-09 R17).
 *
 * `withLock` races its callback against `lockTimeout - 500ms` and releases the
 * lock when that fires, but it cannot cancel the callback: a Redis write that is
 * still in flight can commit after the caller was told the operation failed (no
 * broadcast, clients desync). So every lockTimeout must cover the worst case of
 * everything inside it, which is the sum of the per-call `withTimeout` budgets.
 *
 * Likewise an outer `withTimeout` around a locked operation (gameActions.ts)
 * must cover lock acquisition plus the lock budget, or the outer timer rejects
 * while the inner write still lands.
 *
 * These only bite when Redis stalls, which is exactly the case the invariant is
 * for; on a healthy Redis every operation finishes in milliseconds.
 */
import { TIMEOUTS } from './timeout';
import { RETRY_CONFIG } from '../config/constants';

/** Headroom on top of the summed inner budgets (scheduling, JSON work, notify). */
const SLACK_MS = 1000;
/** `withLock` stops waiting for the callback 500ms before the lock TTL. */
const WITH_LOCK_MARGIN_MS = 500;
/** Per-attempt acquire timeout and retry-delay cap inside distributedLock.ts. */
const LOCK_ACQUIRE_OP_MS = 5000;
const LOCK_MAX_RETRY_DELAY_MS = 500;

/** Lock TTL that covers `redisOps` sequential Redis calls, each bounded by REDIS_OPERATION. */
export function lockBudgetMs(redisOps: number, extraMs = 0): number {
    return redisOps * TIMEOUTS.REDIS_OPERATION + extraMs + SLACK_MS + WITH_LOCK_MARGIN_MS;
}

/**
 * Redis calls in the worst case of `executeGameTransaction`: GET + the
 * compare-and-set eval per attempt, for every optimistic-lock attempt (R18).
 */
export const GAME_TRANSACTION_REDIS_OPS = 2 * RETRY_CONFIG.OPTIMISTIC_LOCK.maxRetries;

/** Total exponential backoff between optimistic-lock attempts. */
export const GAME_TRANSACTION_BACKOFF_MS = Array.from(
    { length: RETRY_CONFIG.OPTIMISTIC_LOCK.maxRetries },
    (_, i) => RETRY_CONFIG.OPTIMISTIC_LOCK.baseDelayMs * 2 ** i
).reduce((a, b) => a + b, 0);

/** Worst-case time to acquire a lock with `maxRetries` attempts. */
export function lockAcquireBudgetMs(maxRetries: number): number {
    return (maxRetries + 1) * (LOCK_ACQUIRE_OP_MS + LOCK_MAX_RETRY_DELAY_MS);
}

/** Outer timeout for a call that acquires a lock and then runs for up to `lockTimeoutMs`. */
export function outerBudgetMs(lockTimeoutMs: number, maxRetries: number): number {
    return lockAcquireBudgetMs(maxRetries) + lockTimeoutMs + SLACK_MS;
}

/** Lock budgets for the game write paths in gameService.ts. */
export const GAME_LOCK_BUDGETS = {
    /** revealCard / endTurn: one Lua eval. */
    SINGLE_SCRIPT: lockBudgetMs(1),
    /** submitClue: getGame + one Lua eval. */
    CLUE: lockBudgetMs(2),
    /** forfeit / abandon / pause / resume / finalizeRound: one executeGameTransaction. */
    TRANSACTION: lockBudgetMs(GAME_TRANSACTION_REDIS_OPS, GAME_TRANSACTION_BACKOFF_MS),
    /** createGame / startNextRound: getGame + room read + word resolution + persist. */
    CREATE: lockBudgetMs(4),
} as const;

/** Lock retry counts used with GAME_LOCK_BUDGETS (kept here so outer budgets can match). */
export const GAME_LOCK_RETRIES = { WRITE: 5, CREATE: 10 } as const;

/**
 * Outer timeouts for the shared apply* actions (gameActions.ts) and game:start:
 * lock acquisition + the lock budget, so the outer timer never gives up on an
 * operation that can still commit.
 */
export const GAME_ACTION_BUDGETS = {
    REVEAL: outerBudgetMs(GAME_LOCK_BUDGETS.SINGLE_SCRIPT, GAME_LOCK_RETRIES.WRITE),
    END_TURN: outerBudgetMs(GAME_LOCK_BUDGETS.SINGLE_SCRIPT, GAME_LOCK_RETRIES.WRITE),
    CLUE: outerBudgetMs(GAME_LOCK_BUDGETS.CLUE, GAME_LOCK_RETRIES.WRITE),
    /** createGame under its lock, then up to 3 more Redis calls (room read, role reset). */
    START: outerBudgetMs(GAME_LOCK_BUDGETS.CREATE, GAME_LOCK_RETRIES.CREATE) + 3 * TIMEOUTS.REDIS_OPERATION,
} as const;

/**
 * Default handler timeout for game and host socket handlers (contextHandler.ts).
 * It must outlast the slowest locked game write a handler can trigger (a
 * transaction path such as forfeit/abandon/pause, or game:start), so the
 * handler never reports failure for a write that later commits. On a healthy
 * Redis handlers finish in milliseconds; this only bounds a stalled Redis.
 */
export const GAME_HANDLER_TIMEOUT_MS =
    Math.max(
        outerBudgetMs(GAME_LOCK_BUDGETS.TRANSACTION, GAME_LOCK_RETRIES.WRITE),
        GAME_ACTION_BUDGETS.START,
        TIMEOUTS.SOCKET_HANDLER
    ) + SLACK_MS;

/** Retry count for the per-player and per-room management locks below. */
export const MANAGEMENT_LOCK_RETRIES = 3;

/**
 * Lock budgets for the `player-mutation:<sessionId>` lock in the player:setTeam,
 * player:setRole and player:setTeamRole handlers (R17b). Each counts the Redis
 * round trips the handler makes while holding the lock.
 */
export const PLAYER_LOCK_BUDGETS = {
    /** getPlayer + getGame + setTeam (getPlayer + Lua) + spectator sync (getPlayer) + room stats (2). */
    SET_TEAM: lockBudgetMs(7),
    /** As SET_TEAM with setRole, plus a getGame for the spymaster view. */
    SET_ROLE: lockBudgetMs(8),
    /**
     * getPlayer + getGame + setTeam (2) + setRole (2) + sync + room stats (2) +
     * getGame. A failed setRole rolls the team back (2 more) and stops there.
     */
    SET_TEAM_ROLE: lockBudgetMs(10),
} as const;

/** Handler timeout for the player role handlers: lock acquisition + the largest lock budget. */
export const PLAYER_HANDLER_TIMEOUT_MS = outerBudgetMs(
    Math.max(...Object.values(PLAYER_LOCK_BUDGETS)),
    MANAGEMENT_LOCK_RETRIES
);

/** Lock budgets for the per-room `bot-manage:` lock in botService (R17b). */
export const BOT_LOCK_BUDGETS = {
    /** getTeamMembers (2) + join Lua + parallel team/config writes + expire, or a parallel rollback. */
    ADD: lockBudgetMs(6),
    /** getPlayer + removePlayer (Lua, token cleanup, or the sequential fallback) + config delete. */
    REMOVE: lockBudgetMs(10),
} as const;

/** Outer timeout for a caller that runs addBot/removeBot plus a few follow-up reads. */
export const BOT_ACTION_BUDGET_MS =
    outerBudgetMs(Math.max(...Object.values(BOT_LOCK_BUDGETS)), MANAGEMENT_LOCK_RETRIES) + 4 * TIMEOUTS.REDIS_OPERATION;

/**
 * Turn-timer lock sites (R17c).
 *
 * `timer:` (timerService.startTimer): stopTimer's del + the set, each budgeted at
 * TIMEOUTS.TIMER_OPERATION. `timer-expire:` (the expiry callback): getGame +
 * endTurn, which itself waits for and holds the `reveal:` lock. `timer-restart:`
 * (after an expiry flips the turn): getRoom + getGame + startTurnTimer, which waits
 * for and holds the `timer:` lock. The old flat 5000ms `timer-restart:` lock gave
 * its callback 4500ms for work that can take far longer, so a slow restart released
 * the lock early and a second restart could interleave with it.
 */
export const TIMER_LOCK_RETRIES = 5;
export const TIMER_EXPIRY_LOCK_RETRIES = 3;
export const TIMER_START_LOCK_MS = 2 * TIMEOUTS.TIMER_OPERATION + SLACK_MS;
export const TIMER_START_BUDGET_MS = outerBudgetMs(TIMER_START_LOCK_MS, TIMER_LOCK_RETRIES);
export const TIMER_EXPIRE_LOCK_MS = lockBudgetMs(1, GAME_ACTION_BUDGETS.END_TURN);
export const TIMER_RESTART_LOCK_MS = lockBudgetMs(2, TIMER_START_BUDGET_MS);
/** Outer timeout around the restart: lock acquisition + the restart lock's budget. */
export const TIMER_RESTART_BUDGET_MS = outerBudgetMs(TIMER_RESTART_LOCK_MS, TIMER_EXPIRY_LOCK_RETRIES);

/**
 * `host-transfer:` on disconnect (R17c): getPlayer + getPlayersInRoom (sMembers +
 * mGet + an orphan-cleanup write) + atomicHostTransfer. The old 3-op budget missed
 * getPlayersInRoom's extra calls.
 */
export const HOST_TRANSFER_LOCK_MS = lockBudgetMs(5);
export const HOST_TRANSFER_LOCK_RETRIES = 5;

