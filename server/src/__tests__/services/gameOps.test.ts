/**
 * Unit tests for the pure game ops (services/game/gameOps.ts). Full move-by-move
 * parity with the Lua scripts lives in integration/gameOpsParity.test.ts; these
 * pin the contracts the Durable Object relies on directly.
 */
import type { GameState } from '../../types';

import { createEngineGame } from '../../bots/engine';
import { endTurnOp, revealCardOp, submitClueOp, clampClueNumber } from '../../services/game/gameOps';

const ctx = { player: 'Ana', timestamp: 1234 };

function freshGame(mode: 'classic' | 'duet' | 'match' = 'classic'): GameState {
    return createEngineGame({ seed: `ops-${mode}`, gameMode: mode });
}

describe('gameOps', () => {
    it('leaves the game untouched when an op is rejected', () => {
        const game = freshGame();
        const before = JSON.stringify(game);
        expect(revealCardOp(game, 0, ctx)).toEqual({ ok: false, error: 'NO_CLUE_GIVEN' });
        expect(revealCardOp(game, 25, ctx)).toEqual({ ok: false, error: 'INVALID_INDEX' });
        expect(revealCardOp(game, 1.5, ctx)).toEqual({ ok: false, error: 'INVALID_INDEX' });
        const other = game.currentTurn === 'red' ? 'blue' : 'red';
        expect(endTurnOp(game, { ...ctx, expectedTeam: other })).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
        expect(JSON.stringify(game)).toBe(before);
    });

    it('rejects every op on a paused or finished game', () => {
        const game = freshGame();
        game.paused = true;
        expect(submitClueOp(game, 'TREE', 2, ctx)).toEqual({ ok: false, error: 'GAME_PAUSED' });
        expect(endTurnOp(game, ctx)).toEqual({ ok: false, error: 'GAME_PAUSED' });
        game.paused = false;
        game.gameOver = true;
        expect(submitClueOp(game, 'TREE', 2, ctx)).toEqual({ ok: false, error: 'GAME_OVER' });
        expect(revealCardOp(game, 0, ctx)).toEqual({ ok: false, error: 'GAME_OVER' });
    });

    it('records one clue per turn with the N+1 budget, clamped like submitClue.lua', () => {
        const game = freshGame();
        const res = submitClueOp(game, 'TREE', 2, ctx);
        expect(res).toEqual({
            ok: true,
            result: { word: 'TREE', number: 2, team: game.currentTurn, guessesAllowed: 3 },
        });
        expect(game.currentClue).toMatchObject({ spymaster: 'Ana', timestamp: 1234 });
        expect(submitClueOp(game, 'BUSH', 1, ctx)).toEqual({ ok: false, error: 'CLUE_ALREADY_GIVEN' });
        expect(clampClueNumber(12)).toBe(9);
        expect(clampClueNumber(-5)).toBe(-1);
        expect(clampClueNumber(Number.NaN)).toBe(0);
    });

    it('records the revealing player and timestamp, and bumps the version', () => {
        const game = freshGame();
        submitClueOp(game, 'TREE', -1, ctx);
        const version = game.stateVersion;
        // One of the guessing team's own cards, so the turn (and clue) stay live.
        const own = game.types.indexOf(game.currentTurn);
        const res = revealCardOp(game, own, { player: 'Bo', timestamp: 99 });
        expect(res.ok).toBe(true);
        expect(game.history?.at(-1)).toMatchObject({ action: 'reveal', index: own, player: 'Bo', timestamp: 99 });
        expect(game.stateVersion).toBe(version + 1);
        expect(revealCardOp(game, own, ctx)).toEqual({ ok: false, error: 'ALREADY_REVEALED' });
    });

    it('persists the end reason when a reveal ends the game (N7)', () => {
        const game = freshGame();
        submitClueOp(game, 'TREE', -1, ctx);
        const assassin = game.types.indexOf('assassin');
        const res = revealCardOp(game, assassin, ctx);
        expect(res.ok && res.result.gameOver).toBe(true);
        expect(game.endReason).toBe('assassin');
    });

    it('rejects a truncated board as corrupted before mutating (N9)', () => {
        const game = freshGame();
        submitClueOp(game, 'TREE', -1, ctx);
        game.types = game.types.slice(0, 10);
        const before = JSON.stringify(game);
        expect(revealCardOp(game, 20, ctx)).toEqual({ ok: false, error: 'CORRUPTED_DATA' });
        expect(JSON.stringify(game)).toBe(before);
    });

    it('caps history at the requested size', () => {
        const game = freshGame();
        for (let i = 0; i < 5; i++) endTurnOp(game, { ...ctx, maxHistoryEntries: 3 });
        expect(game.history).toHaveLength(3);
    });
});
