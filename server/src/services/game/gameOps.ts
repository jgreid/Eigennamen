/**
 * Pure, synchronous game operations: the TypeScript twins of revealCard.lua,
 * submitClue.lua and endTurn.lua.
 *
 * The Cloudflare room Durable Object (backlog R92, docs/CLOUDFLARE_MIGRATION.md)
 * runs one event at a time, so it needs no Lua for atomicity: it calls these on
 * the game it holds. Each op checks every precondition the script checks, in the
 * same order and with the same error code, BEFORE it mutates anything, so a
 * rejected op leaves the game exactly as it was (as a rejected script leaves the
 * Redis key). On success it mutates `game` in place, as the script rewrites the
 * key, and returns the same result object.
 *
 * Parity with the scripts is pinned by `__tests__/integration/gameOpsParity.test.ts`,
 * which drives the real scripts on real Redis and these ops through identical
 * seeded sequences and compares the whole game after every step. Change a script
 * and its twin here together.
 *
 * Kept free of Redis, logging and Node built-ins beyond what revealEngine and
 * gameRules already import, so the Worker bundle can import it.
 */
import type { CardType, ClueResult, EndTurnResult, GameState, RevealResult, Team } from '../../types';

import { BOARD_SIZE, GAME_HISTORY } from '../../config/constants';
import { CLUE_NUMBER_MAX, CLUE_NUMBER_UNLIMITED } from '../../shared/gameRules';
import { buildRevealResult, determineRevealOutcome, executeCardReveal, switchTurn } from './revealEngine';

/** The error codes the Lua scripts return, verbatim. */
export type GameOpError =
    | 'INVALID_INDEX'
    | 'GAME_OVER'
    | 'GAME_PAUSED'
    | 'NOT_YOUR_TURN'
    | 'NO_CLUE_GIVEN'
    | 'NO_GUESSES'
    | 'ALREADY_REVEALED'
    | 'CLUE_ALREADY_GIVEN'
    | 'CORRUPTED_DATA';

export type GameOpResult<T> = { ok: true; result: T } | { ok: false; error: GameOpError };

export interface GameOpContext {
    /** Nickname recorded in history (`player` / `spymaster`). */
    player: string;
    /** Milliseconds since the epoch, recorded in history. */
    timestamp: number;
    /** Race guard: reject with NOT_YOUR_TURN unless it is this team's turn. Empty = no guard. */
    expectedTeam?: Team | '' | null;
    /** History cap; defaults to GAME_HISTORY.MAX_ENTRIES (the scripts fall back to 100 only on a bad ARGV). */
    maxHistoryEntries?: number;
}

function fail<T>(error: GameOpError): GameOpResult<T> {
    return { ok: false, error };
}

function capHistory(game: GameState, max: number): void {
    if (game.history && game.history.length > max) {
        game.history = game.history.slice(-max);
    }
}

function historyCap(ctx: GameOpContext): number {
    const max = ctx.maxHistoryEntries;
    return typeof max === 'number' && Number.isFinite(max) && max >= 1 ? Math.floor(max) : GAME_HISTORY.MAX_ENTRIES;
}

/** Shared guards of all three scripts: game over, paused, whose turn. */
function turnGuard(game: GameState, ctx: GameOpContext): GameOpError | null {
    if (game.gameOver) return 'GAME_OVER';
    if (game.paused) return 'GAME_PAUSED';
    if (ctx.expectedTeam && game.currentTurn !== ctx.expectedTeam) return 'NOT_YOUR_TURN';
    return null;
}

/**
 * Clamp a clue number the way submitClue.lua does: missing/NaN → 0, below the
 * unlimited sentinel (-1) → -1, above the cap → the cap.
 */
export function clampClueNumber(n: number): number {
    if (!Number.isFinite(n)) return 0;
    const truncated = Math.trunc(n);
    if (truncated < CLUE_NUMBER_UNLIMITED) return CLUE_NUMBER_UNLIMITED;
    return truncated > CLUE_NUMBER_MAX ? CLUE_NUMBER_MAX : truncated;
}

/** submitClue.lua: record the current team's clue and its guess budget. */
export function submitClueOp(
    game: GameState,
    word: string,
    clueNumber: number,
    ctx: GameOpContext
): GameOpResult<ClueResult> {
    const guard = turnGuard(game, ctx);
    if (guard) return fail(guard);
    if (game.currentClue) return fail('CLUE_ALREADY_GIVEN');

    const number = clampClueNumber(clueNumber);
    // N grants N+1 guesses; 0 (anti-clue) and -1 (unlimited) both map to the 0 = unlimited sentinel.
    const guessesAllowed = number >= 1 ? number + 1 : 0;
    const team = game.currentTurn;

    game.currentClue = { team, word, number, spymaster: ctx.player, timestamp: ctx.timestamp };
    game.guessesUsed = 0;
    game.guessesAllowed = guessesAllowed;
    (game.clues = game.clues || []).push({ team, word, number, spymaster: ctx.player, timestamp: ctx.timestamp });
    (game.history = game.history || []).push({
        action: 'clue',
        team,
        word,
        number,
        guessesAllowed,
        spymaster: ctx.player,
        timestamp: ctx.timestamp,
    });
    capHistory(game, historyCap(ctx));
    game.stateVersion = (game.stateVersion ?? 0) + 1;

    return { ok: true, result: { word, number, team, guessesAllowed } };
}

/** revealCard.lua: reveal one card, score it, and settle the turn or the game. */
export function revealCardOp(game: GameState, index: number, ctx: GameOpContext): GameOpResult<RevealResult> {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= BOARD_SIZE) {
        return fail('INVALID_INDEX');
    }
    const guard = turnGuard(game, ctx);
    if (guard) return fail(guard);
    // A real clue must be active: guessesAllowed=0 alone can't tell "no clue yet" from "unlimited" (P0-2).
    if (!game.currentClue) return fail('NO_CLUE_GIVEN');
    if (game.guessesAllowed > 0 && game.guessesUsed >= game.guessesAllowed) return fail('NO_GUESSES');
    if (game.revealed[index]) return fail('ALREADY_REVEALED');

    // Reject a truncated types/duetTypes array before mutating (N9).
    const perspective =
        game.gameMode === 'duet' && game.currentTurn === 'blue' && game.duetTypes ? game.duetTypes : game.types;
    if (perspective[index] === undefined || perspective[index] === null) return fail('CORRUPTED_DATA');

    const revealingTeam = game.currentTurn;
    const type: CardType = executeCardReveal(game, index);
    // The ordinal before determineRevealOutcome resets guessesUsed on a turn switch (N6).
    const guessNumber = game.guessesUsed ?? 0;

    if (game.gameMode === 'match' && game.cardScores) {
        const cs = game.cardScores[index] ?? 0;
        if (cs !== 0) {
            if (revealingTeam === 'red') game.redMatchScore = (game.redMatchScore ?? 0) + cs;
            else game.blueMatchScore = (game.blueMatchScore ?? 0) + cs;
        }
    }

    const outcome = determineRevealOutcome(game, type, revealingTeam);

    (game.history = game.history || []).push({
        action: 'reveal',
        index,
        word: game.words[index] as string,
        type,
        team: revealingTeam,
        player: ctx.player,
        guessNumber,
        timestamp: ctx.timestamp,
    });
    capHistory(game, historyCap(ctx));

    // Persist why the game ended so history can tell a duet loss from a completion (N7).
    if (game.gameOver && outcome.endReason && outcome.endReason !== 'maxGuesses') {
        game.endReason = outcome.endReason;
    }
    game.stateVersion = (game.stateVersion ?? 0) + 1;

    return { ok: true, result: buildRevealResult(game, index, type, outcome) };
}

/** endTurn.lua: pass the turn to the other team and clear the clue. */
export function endTurnOp(game: GameState, ctx: GameOpContext): GameOpResult<EndTurnResult> {
    const guard = turnGuard(game, ctx);
    if (guard) return fail(guard);

    const previousTurn = game.currentTurn;
    switchTurn(game);
    (game.history = game.history || []).push({
        action: 'endTurn',
        fromTeam: previousTurn,
        toTeam: game.currentTurn,
        player: ctx.player,
        timestamp: ctx.timestamp,
    });
    capHistory(game, historyCap(ctx));
    game.stateVersion = (game.stateVersion ?? 0) + 1;

    return { ok: true, result: { previousTurn, currentTurn: game.currentTurn } };
}
