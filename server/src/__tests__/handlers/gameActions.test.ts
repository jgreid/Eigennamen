/**
 * R85: once a game action has committed, its follow-up steps are best-effort.
 * A failing timer stop / round finalization must not skip the game:over
 * broadcast or report an error for a move that went through.
 */

jest.mock('../../services/gameService', () => ({
    revealCard: jest.fn(),
    endTurn: jest.fn(),
    submitClue: jest.fn(),
}));
jest.mock('../../services/roomService', () => ({
    getRoom: jest.fn(),
    debouncedRefreshRoomTTL: jest.fn(),
}));
jest.mock('../../socket/socketFunctionProvider', () => ({
    getSocketFunctions: jest.fn(),
}));
jest.mock('../../socket/safeEmit', () => ({
    safeEmitToRoom: jest.fn(),
}));
jest.mock('../../socket/handlers/gameHandlerUtils', () => ({
    saveCompletedGameHistory: jest.fn(),
    handleMatchRoundFinalization: jest.fn(),
}));
jest.mock('../../utils/logger', () => ({
    __esModule: true,
    default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import type { Server } from 'socket.io';
import * as gameService from '../../services/gameService';
import * as roomService from '../../services/roomService';
import { getSocketFunctions } from '../../socket/socketFunctionProvider';
import { safeEmitToRoom } from '../../socket/safeEmit';
import { saveCompletedGameHistory, handleMatchRoundFinalization } from '../../socket/handlers/gameHandlerUtils';
import logger from '../../utils/logger';
import { applyReveal, applyEndTurn, applyClue } from '../../socket/handlers/gameActions';

const io = {} as Server;
const actor = { sessionId: 'session-abc', nickname: 'Ada', team: 'red' as const };
const startTurnTimer = jest.fn();
const stopTurnTimer = jest.fn();

function emittedEvents(): string[] {
    return (safeEmitToRoom as jest.Mock).mock.calls.map((call) => call[2] as string);
}

beforeEach(() => {
    (getSocketFunctions as jest.Mock).mockReturnValue({ startTurnTimer, stopTurnTimer });
    (roomService.getRoom as jest.Mock).mockResolvedValue({ settings: { turnTimer: 60 } });
    (roomService.debouncedRefreshRoomTTL as jest.Mock).mockResolvedValue(undefined);
    startTurnTimer.mockResolvedValue(undefined);
    stopTurnTimer.mockResolvedValue(undefined);
    (handleMatchRoundFinalization as jest.Mock).mockResolvedValue(undefined);
    (saveCompletedGameHistory as jest.Mock).mockResolvedValue(undefined);
});

const gameOverReveal = {
    index: 3,
    type: 'assassin',
    word: 'BANK',
    redScore: 2,
    blueScore: 4,
    currentTurn: 'red',
    guessesUsed: 1,
    guessesAllowed: 2,
    turnEnded: true,
    gameOver: true,
    winner: 'blue',
    endReason: 'assassin',
    allTypes: ['red', 'blue'],
};

describe('applyReveal post-commit steps (R85)', () => {
    test('still broadcasts game:over and saves history when stopping the timer fails', async () => {
        (gameService.revealCard as jest.Mock).mockResolvedValue(gameOverReveal);
        stopTurnTimer.mockRejectedValue(new Error('redis blip'));

        await expect(applyReveal(io, 'ROOM01', actor, 3)).resolves.toBe(gameOverReveal);

        expect(emittedEvents()).toEqual(['game:cardRevealed', 'game:over']);
        expect(handleMatchRoundFinalization).toHaveBeenCalled();
        expect(saveCompletedGameHistory).toHaveBeenCalledWith('ROOM01');
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('stopTurnTimer'));
    });

    test('still broadcasts game:over when match-round finalization fails', async () => {
        (gameService.revealCard as jest.Mock).mockResolvedValue(gameOverReveal);
        (handleMatchRoundFinalization as jest.Mock).mockRejectedValue(new Error('cas conflict'));

        await expect(applyReveal(io, 'ROOM01', actor, 3)).resolves.toBe(gameOverReveal);

        expect(emittedEvents()).toContain('game:over');
        expect(saveCompletedGameHistory).toHaveBeenCalled();
    });

    test('a failed timer restart after a turn-ending reveal is not reported as a failed reveal', async () => {
        const reveal = { ...gameOverReveal, type: 'neutral', gameOver: false, winner: null };
        (gameService.revealCard as jest.Mock).mockResolvedValue(reveal);
        startTurnTimer.mockRejectedValue(new Error('lock busy'));

        await expect(applyReveal(io, 'ROOM01', actor, 3)).resolves.toBe(reveal);
        expect(roomService.debouncedRefreshRoomTTL).toHaveBeenCalledWith('ROOM01');
    });

    test('a failed reveal itself still rejects', async () => {
        (gameService.revealCard as jest.Mock).mockRejectedValue(new Error('NOT_YOUR_TURN'));

        await expect(applyReveal(io, 'ROOM01', actor, 3)).rejects.toThrow('NOT_YOUR_TURN');
        expect(emittedEvents()).toEqual([]);
    });
});

describe('applyEndTurn / applyClue post-commit steps (R85)', () => {
    test('endTurn resolves when the timer restart fails', async () => {
        const result = { currentTurn: 'blue', previousTurn: 'red' };
        (gameService.endTurn as jest.Mock).mockResolvedValue(result);
        startTurnTimer.mockRejectedValue(new Error('redis blip'));

        await expect(applyEndTurn(io, 'ROOM01', actor)).resolves.toBe(result);
        expect(emittedEvents()).toEqual(['game:turnEnded']);
        expect(roomService.debouncedRefreshRoomTTL).toHaveBeenCalled();
    });

    test('clue resolves when the TTL refresh fails', async () => {
        const result = { word: 'FRUIT', number: 2, team: 'red', guessesAllowed: 3 };
        (gameService.submitClue as jest.Mock).mockResolvedValue(result);
        (roomService.debouncedRefreshRoomTTL as jest.Mock).mockRejectedValue(new Error('redis blip'));

        await expect(applyClue(io, 'ROOM01', actor, 'FRUIT', 2)).resolves.toBe(result);
        expect(emittedEvents()).toEqual(['game:clueGiven']);
    });
});
