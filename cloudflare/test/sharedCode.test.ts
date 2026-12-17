import { describe, expect, it } from 'vitest';

import { createEngineGame } from '../../server/src/bots/engine';
import { revealCardOp, submitClueOp } from '../../server/src/services/game/gameOps';

// The room object runs the server's rule code; this pins that it loads under the
// Worker's module setup (logger shim, no Redis) and plays a move.
describe('shared server rule code in the Worker build', () => {
    it('plays a clue and a reveal through the pure game ops', () => {
        const game = createEngineGame({ seed: 'worker', gameMode: 'classic' });
        const ctx = { player: 'Ana', timestamp: 1 };
        expect(submitClueOp(game, 'TREE', 1, ctx).ok).toBe(true);
        const own = game.types.indexOf(game.currentTurn);
        const res = revealCardOp(game, own, ctx);
        expect(res.ok && res.result.type).toBe(game.currentTurn);
    });
});
