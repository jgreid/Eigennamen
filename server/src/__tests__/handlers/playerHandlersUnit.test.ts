/**
 * Player Handlers Unit Tests
 *
 * Comprehensive tests for player socket event handlers
 */

// Mock dependencies before requiring the module
jest.mock('../../services/playerService');
jest.mock('../../services/gameService');
jest.mock('../../utils/logger');
jest.mock('../../utils/distributedLock', () => ({
    withLock: jest.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
}));
const { SAFE_ERROR_CODES, createMockRateLimitHandler } = require('../helpers/mocks');
jest.mock('../../socket/rateLimitHandler', () => ({
    createRateLimitedHandler: createMockRateLimitHandler(SAFE_ERROR_CODES),
}));

const playerService = require('../../services/playerService');
const gameService = require('../../services/gameService');
const { derivePlayerId } = require('../../services/player/publicId');

// Opaque public ids clients use to reference players (N1).
const SELF_PLAYER_ID = derivePlayerId('session-1');
const TARGET_PLAYER_ID = derivePlayerId('session-2');

describe('Player Handlers', () => {
    let mockIo;
    let mockSocket;
    let eventHandlers;

    beforeEach(() => {
        jest.clearAllMocks();

        // Create mock socket
        mockSocket = {
            id: 'socket-1',
            sessionId: 'session-1',
            roomCode: 'TEST12',
            on: jest.fn((event, handler) => {
                if (!eventHandlers) eventHandlers = {};
                eventHandlers[event] = handler;
            }),
            emit: jest.fn(),
            join: jest.fn(),
            leave: jest.fn(),
        };

        // Create mock io
        mockIo = {
            to: jest.fn().mockReturnValue({
                emit: jest.fn(),
            }),
            // io.in('player:<id>').fetchSockets() — how the kick handler finds the
            // target's live socket(s), TTL-independent. Defaults to none connected.
            in: jest.fn().mockReturnValue({
                fetchSockets: jest.fn().mockResolvedValue([]),
            }),
            sockets: {
                sockets: new Map(),
            },
        };

        // Reset event handlers
        eventHandlers = {};

        // Set up default mocks
        playerService.getPlayer.mockResolvedValue({
            sessionId: 'session-1',
            nickname: 'TestPlayer',
            roomCode: 'TEST12',
            team: 'red',
            role: null,
            isHost: false,
        });
        playerService.setTeam.mockResolvedValue({
            sessionId: 'session-1',
            nickname: 'TestPlayer',
            team: 'blue',
        });
        playerService.setRole.mockResolvedValue({
            sessionId: 'session-1',
            nickname: 'TestPlayer',
            roomCode: 'TEST12',
            role: 'spymaster',
        });
        playerService.setNickname.mockResolvedValue({
            sessionId: 'session-1',
            nickname: 'NewNickname',
            roomCode: 'TEST12',
        });
        playerService.getPlayersInRoom.mockResolvedValue([]);
        playerService.getSocketId.mockResolvedValue(null);
        playerService.removePlayer.mockResolvedValue(undefined);
        playerService.getRoomStats.mockResolvedValue({});
        // Real one-way derivation through the auto-mocked barrel — broadcasts
        // carry playerId, never sessionId (N1); rosters go through the public
        // projection (N2), pass-through here.
        playerService.derivePlayerId.mockImplementation(
            jest.requireActual('../../services/player/publicId').derivePlayerId
        );
        playerService.toPublicPlayers.mockImplementation((arr) => arr);

        // Default game mock - no game
        gameService.getGame.mockResolvedValue(null);

        // Load handlers
        const playerHandlers = require('../../socket/handlers/playerHandlers');
        playerHandlers(mockIo, mockSocket);
    });

    // No need for resetModules - clearAllMocks in beforeEach is sufficient

    describe('player:setTeam', () => {
        test('successfully sets team for player', async () => {
            await eventHandlers['player:setTeam']({ team: 'blue' });

            // When no game exists, shouldCheckEmpty is false
            expect(playerService.setTeam).toHaveBeenCalledWith('session-1', 'blue', false);
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
            expect(mockIo.to().emit).toHaveBeenCalledWith('player:updated', {
                playerId: SELF_PLAYER_ID,
                changes: { team: 'blue' },
            });
        });

        test('emits error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('must be in a room'),
            });
        });

        test('emits error when player not found', async () => {
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });

        test('prevents team switch during active turn for spymaster', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'spymaster',
                nickname: 'TestPlayer',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                currentTurn: 'red',
            });

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('Cannot change'),
            });
        });

        test('prevents team switch during active turn for clicker', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'blue',
                role: 'clicker',
                nickname: 'TestPlayer',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                currentTurn: 'blue',
            });

            await eventHandlers['player:setTeam']({ team: 'red' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('Cannot change'),
            });
        });

        test('allows team switch when game is over', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'spymaster',
                nickname: 'TestPlayer',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: true,
                currentTurn: 'red',
            });

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(playerService.setTeam).toHaveBeenCalled();
        });

        test('allows team switch when not current turn for non-spymaster', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'clicker',
                nickname: 'TestPlayer',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                currentTurn: 'blue', // Different team's turn
            });

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(playerService.setTeam).toHaveBeenCalled();
        });

        test('broadcasts team change on success', async () => {
            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(playerService.setTeam).toHaveBeenCalled();
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
        });

        test('handles service error gracefully', async () => {
            playerService.setTeam.mockRejectedValue(new Error('Database error'));

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: 'SERVER_ERROR',
                message: 'An unexpected error occurred',
            });
            // Note: logger.error is called by rateLimitHandler (which is mocked),
            // so we don't test for it here
        });
    });

    describe('player:setRole', () => {
        test('successfully sets role for player', async () => {
            await eventHandlers['player:setRole']({ role: 'clicker' });

            expect(playerService.setRole).toHaveBeenCalledWith('session-1', 'clicker');
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
        });

        test('emits error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:setRole']({ role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('must be in a room'),
            });
        });

        test('succeeds even when setRole returns player in different room', async () => {
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'OTHER',
                role: 'spymaster',
            });

            await eventHandlers['player:setRole']({ role: 'spymaster' });

            // No longer checks roomCode mismatch after setRole
            expect(mockSocket.emit).not.toHaveBeenCalledWith('player:error', expect.anything());
        });

        test('sends spymaster view when becoming spymaster', async () => {
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                types: ['red', 'blue', 'neutral', 'assassin'],
            });

            await eventHandlers['player:setRole']({ role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: ['red', 'blue', 'neutral', 'assassin'],
            });
        });

        test('does not send spymaster view when game is over', async () => {
            gameService.getGame.mockResolvedValue({
                gameOver: true,
                types: ['red', 'blue', 'neutral', 'assassin'],
            });

            await eventHandlers['player:setRole']({ role: 'spymaster' });

            expect(mockSocket.emit).not.toHaveBeenCalledWith('game:spymasterView', expect.any(Object));
        });

        test('does not send spymaster view for non-spymaster role', async () => {
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                role: 'clicker',
            });

            await eventHandlers['player:setRole']({ role: 'clicker' });

            expect(mockSocket.emit).not.toHaveBeenCalledWith('game:spymasterView', expect.any(Object));
        });

        test('broadcasts role change on success', async () => {
            await eventHandlers['player:setRole']({ role: 'spymaster' });

            expect(playerService.setRole).toHaveBeenCalled();
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
        });

        test('handles service error gracefully', async () => {
            playerService.setRole.mockRejectedValue(new Error('Role error'));

            await eventHandlers['player:setRole']({ role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: 'SERVER_ERROR',
                message: 'An unexpected error occurred',
            });
        });
    });

    describe('player:setNickname', () => {
        test('successfully sets nickname', async () => {
            await eventHandlers['player:setNickname']({ nickname: 'NewName' });

            expect(playerService.setNickname).toHaveBeenCalledWith('session-1', 'NewName');
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
        });

        test('emits error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:setNickname']({ nickname: 'NewName' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('must be in a room'),
            });
        });

        test('succeeds even when setNickname returns player in different room', async () => {
            playerService.setNickname.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'OTHER',
                nickname: 'NewName',
            });

            await eventHandlers['player:setNickname']({ nickname: 'NewName' });

            // No longer checks roomCode mismatch after setNickname
            expect(mockSocket.emit).not.toHaveBeenCalledWith('player:error', expect.anything());
        });

        test('sanitizes nickname before broadcasting', async () => {
            playerService.setNickname.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                nickname: 'CleanNickname',
            });

            await eventHandlers['player:setNickname']({ nickname: 'CleanNickname' });

            expect(mockIo.to().emit).toHaveBeenCalledWith('player:updated', {
                playerId: SELF_PLAYER_ID,
                changes: { nickname: expect.any(String) },
            });
        });

        test('broadcasts nickname change on success', async () => {
            await eventHandlers['player:setNickname']({ nickname: 'NewNickname' });

            expect(playerService.setNickname).toHaveBeenCalled();
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
        });
    });

    describe('player:kick', () => {
        beforeEach(() => {
            // Setup host as requester
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Host',
                roomCode: 'TEST12',
                isHost: true,
            });
            // Target is referenced by its opaque playerId and resolved within
            // the room (N1).
            playerService.findPlayerByPublicId.mockResolvedValue({
                sessionId: 'session-2',
                nickname: 'Target',
                roomCode: 'TEST12',
                isHost: false,
            });
        });

        test('successfully kicks player', async () => {
            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(playerService.findPlayerByPublicId).toHaveBeenCalledWith('TEST12', TARGET_PLAYER_ID);

            expect(playerService.removePlayer).toHaveBeenCalledWith('session-2');
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
            expect(mockIo.to().emit).toHaveBeenCalledWith('player:kicked', expect.any(Object));
        });

        test('emits error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockReset();
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('must be in a room'),
            });
        });

        test('emits error when no target player ID provided', async () => {
            await eventHandlers['player:kick']({});

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringMatching(/required|expected string/i), // Zod v3: "Required", Zod v4: "expected string, received undefined"
            });
        });

        test('emits error when null data provided', async () => {
            await eventHandlers['player:kick'](null);

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });

        test('emits error when requester is not host', async () => {
            playerService.getPlayer.mockReset();
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'NotHost',
                roomCode: 'TEST12',
                isHost: false,
            });

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });

        test('emits error when trying to kick self', async () => {
            playerService.getPlayer.mockReset();
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Host',
                roomCode: 'TEST12',
                isHost: true,
            });
            // The self-kick check happens AFTER the playerId resolves to the
            // host's own session (N1).
            playerService.findPlayerByPublicId.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Host',
                roomCode: 'TEST12',
                isHost: true,
            });

            await eventHandlers['player:kick']({ targetPlayerId: SELF_PLAYER_ID });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('Cannot kick yourself'),
            });
        });

        test('emits error when target player not found', async () => {
            playerService.findPlayerByPublicId.mockResolvedValue(null);

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(playerService.removePlayer).not.toHaveBeenCalled();
            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });

        test('emits error when target player in different room', async () => {
            // findPlayerByPublicId is room-scoped, so a target seated in another
            // room never resolves within this room's roster (N1).
            playerService.findPlayerByPublicId.mockResolvedValue(null);

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });

        test('disconnects target socket found via the player room (any TTL)', async () => {
            const mockTargetSocket = {
                emit: jest.fn(),
                leave: jest.fn(),
                disconnect: jest.fn(),
            };
            mockIo.in.mockReturnValue({
                fetchSockets: jest.fn().mockResolvedValue([mockTargetSocket]),
            });

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            // Targets the player room, not the session→socket mapping.
            expect(mockIo.in).toHaveBeenCalledWith('player:session-2');
            expect(mockTargetSocket.emit).toHaveBeenCalledWith('room:kicked', {
                reason: expect.any(String),
            });
            expect(mockTargetSocket.leave).toHaveBeenCalledWith('room:TEST12');
            expect(mockTargetSocket.disconnect).toHaveBeenCalledWith(true);
        });

        test('handles case when no target socket is connected', async () => {
            mockIo.in.mockReturnValue({
                fetchSockets: jest.fn().mockResolvedValue([]),
            });

            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            // Should still complete without error
            expect(playerService.removePlayer).toHaveBeenCalledWith('session-2');
        });

        test('removes player on kick', async () => {
            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(playerService.removePlayer).toHaveBeenCalled();
        });

        test('broadcasts updated player list after kick', async () => {
            await eventHandlers['player:kick']({ targetPlayerId: TARGET_PLAYER_ID });

            expect(mockIo.to().emit).toHaveBeenCalledWith('room:playerLeft', expect.any(Object));
        });
    });

    describe('player:setTeamRole', () => {
        test('successfully sets team and role atomically', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'TestPlayer',
                roomCode: 'TEST12',
                team: 'red',
                role: null,
                isHost: false,
            });
            playerService.setTeam.mockResolvedValue({
                sessionId: 'session-1',
                team: 'blue',
                role: null,
            });
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'blue',
                role: 'spymaster',
            });

            await eventHandlers['player:setTeamRole']({ team: 'blue', role: 'spymaster' });

            expect(playerService.setTeam).toHaveBeenCalledWith('session-1', 'blue', false);
            expect(playerService.setRole).toHaveBeenCalledWith('session-1', 'spymaster');
            expect(mockIo.to).toHaveBeenCalledWith('room:TEST12');
            expect(mockIo.to().emit).toHaveBeenCalledWith('player:updated', {
                playerId: SELF_PLAYER_ID,
                changes: { team: 'blue', role: 'spymaster' },
            });
        });

        test('skips setTeam when already on the target team', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'TestPlayer',
                roomCode: 'TEST12',
                team: 'red',
                role: null,
                isHost: false,
            });
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'clicker',
            });

            await eventHandlers['player:setTeamRole']({ team: 'red', role: 'clicker' });

            expect(playerService.setTeam).not.toHaveBeenCalled();
            expect(playerService.setRole).toHaveBeenCalledWith('session-1', 'clicker');
        });

        test('emits error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['player:setTeamRole']({ team: 'blue', role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('must be in a room'),
            });
        });

        test('prevents team switch during active turn for spymaster', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'spymaster',
                nickname: 'TestPlayer',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                currentTurn: 'red',
            });

            await eventHandlers['player:setTeamRole']({ team: 'blue', role: 'clicker' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: expect.any(String),
                message: expect.stringContaining('Cannot change'),
            });
            expect(playerService.setTeam).not.toHaveBeenCalled();
            expect(playerService.setRole).not.toHaveBeenCalled();
        });

        test('sends spymaster view when becoming spymaster via atomic change', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'TestPlayer',
                roomCode: 'TEST12',
                team: 'red',
                role: null,
                isHost: false,
            });
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                types: ['red', 'blue', 'neutral', 'assassin'],
            });

            await eventHandlers['player:setTeamRole']({ team: 'red', role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: ['red', 'blue', 'neutral', 'assassin'],
            });
        });

        test('does not send spymaster view for clicker role', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'TestPlayer',
                roomCode: 'TEST12',
                team: 'red',
                role: null,
                isHost: false,
            });
            playerService.setRole.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'clicker',
            });

            await eventHandlers['player:setTeamRole']({ team: 'red', role: 'clicker' });

            expect(mockSocket.emit).not.toHaveBeenCalledWith('game:spymasterView', expect.any(Object));
        });

        test('handles service error gracefully', async () => {
            playerService.setRole.mockRejectedValue(new Error('Role error'));

            await eventHandlers['player:setTeamRole']({ team: 'red', role: 'spymaster' });

            expect(mockSocket.emit).toHaveBeenCalledWith('player:error', {
                code: 'SERVER_ERROR',
                message: 'An unexpected error occurred',
            });
        });
    });

    describe('R17b: player-mutation lock budgets', () => {
        const { withLock } = require('../../utils/distributedLock');
        const { PLAYER_LOCK_BUDGETS, MANAGEMENT_LOCK_RETRIES } = require('../../utils/lockBudgets');

        test.each([
            ['player:setTeam', { team: 'blue' }, 'SET_TEAM'],
            ['player:setRole', { role: 'clicker' }, 'SET_ROLE'],
            ['player:setTeamRole', { team: 'blue', role: 'clicker' }, 'SET_TEAM_ROLE'],
        ])('%s sizes its lock from the Redis calls it makes', async (event, payload, budget) => {
            (withLock as jest.Mock).mockClear();
            await eventHandlers[event as string](payload);
            const call = (withLock as jest.Mock).mock.calls.find((c: unknown[]) =>
                String(c[0]).startsWith('player-mutation:')
            );
            expect(call).toBeDefined();
            expect(call[2]).toEqual({
                lockTimeout: PLAYER_LOCK_BUDGETS[budget as string],
                maxRetries: MANAGEMENT_LOCK_RETRIES,
            });
        });
    });

    describe('player:setTeam edge cases', () => {
        test('uses checkEmpty flag for active game team switch', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                team: 'red',
                role: 'spectator',
            });
            gameService.getGame.mockResolvedValue({
                currentTurn: 'red',
                gameOver: false,
            });
            playerService.setTeam.mockResolvedValue({
                sessionId: 'session-1',
                team: 'blue',
                nickname: 'TestPlayer',
            });

            await eventHandlers['player:setTeam']({ team: 'blue' });

            expect(playerService.setTeam).toHaveBeenCalledWith(
                'session-1',
                'blue',
                true // checkEmpty flag
            );
        });
    });

    describe('player:kick edge cases', () => {
        test('handles target socket not in sockets map', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'TEST12',
                isHost: true,
                nickname: 'Host',
            });
            playerService.findPlayerByPublicId.mockResolvedValue({
                sessionId: 'target-session',
                roomCode: 'TEST12',
                nickname: 'TargetPlayer',
                isHost: false,
            });
            playerService.getSocketId.mockResolvedValue('nonexistent-socket-id');
            playerService.removePlayer.mockResolvedValue(undefined);
            playerService.getPlayersInRoom.mockResolvedValue([]);

            await eventHandlers['player:kick']({ targetPlayerId: derivePlayerId('target-session') });

            // Should still complete without crashing
            expect(playerService.removePlayer).toHaveBeenCalled();
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
