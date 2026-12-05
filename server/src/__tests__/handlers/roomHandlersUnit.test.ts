/**
 * Room Handlers Unit Tests
 *
 * Comprehensive tests for room socket event handlers
 * Updated for simplified room ID API (no passwords)
 */

// Mock dependencies
jest.mock('../../services/roomService');
jest.mock('../../services/gameService');
jest.mock('../../services/playerService');
jest.mock('../../services/botService');
jest.mock('../../utils/logger');
const { SAFE_ERROR_CODES, createMockRateLimitHandler } = require('../helpers/mocks');
// Default: the 'room:join:failed' limiter never blocks. Individual tests can
// override getSocketRateLimiter's return value to simulate the ceiling being hit.
const mockJoinFailedLimiter = jest.fn((_socket: unknown, _data: unknown, next: (err?: Error) => void) => next());
const mockGetSocketRateLimiter = jest.fn(() => ({ getLimiter: () => mockJoinFailedLimiter }));
jest.mock('../../socket/rateLimitHandler', () => ({
    createRateLimitedHandler: createMockRateLimitHandler(SAFE_ERROR_CODES),
    getSocketRateLimiter: mockGetSocketRateLimiter,
}));
jest.mock('../../socket/socketFunctionProvider', () => ({
    getSocketFunctions: jest.fn(() => ({
        getTimerStatus: jest.fn().mockResolvedValue({
            remainingSeconds: 30,
            endTime: Date.now() + 30000,
            isPaused: false,
        }),
    })),
}));

// Mock timeout to just pass through the promise
jest.mock('../../utils/timeout', () => ({
    withTimeout: jest.fn((promise) => promise),
    TIMEOUTS: {
        SOCKET_HANDLER: 30000,
        JOIN_ROOM: 15000,
        RECONNECT: 15000,
    },
}));

// Mock validation to pass through
jest.mock('../../middleware/validation', () => ({
    validateInput: jest.fn((schema, data) => data),
}));

// room:reconnect now serializes its connected:true write under the same
// player-mutation lock the disconnect path uses (docs/HARDENING_PLAN.md P0-4) —
// bypass the real Redis-backed lock in this unit-test context.
jest.mock('../../utils/distributedLock', () => ({
    withLock: jest.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
}));

const roomService = require('../../services/roomService');
const gameService = require('../../services/gameService');
const playerService = require('../../services/playerService');
const botService = require('../../services/botService');
const _logger = require('../../utils/logger');
const { getSocketFunctions } = require('../../socket/socketFunctionProvider');
const { clearGameStateCache } = require('../../socket/playerContext');

describe('Room Handlers', () => {
    let mockIo;
    let mockSocket;
    let eventHandlers;

    beforeEach(() => {
        jest.clearAllMocks();
        clearGameStateCache();

        // Public-player projection used at peer-broadcast sites (N2) — pass through.
        playerService.toPublicPlayer.mockImplementation((p) => p);
        playerService.toPublicPlayers.mockImplementation((arr) => arr);
        // Direct-to-self projection (room:created player / room:joined you /
        // room:resynced you) — pass through, like the public projections above.
        playerService.toSelfPlayer.mockImplementation((p) => p);
        // Peer-facing room projection (R1) — pass through here; the projection
        // itself is covered by publicRoom.test.ts and the R1 regression below.
        roomService.toPublicRoom.mockImplementation((room) => room);
        // Real one-way derivation for peer-facing playerId fields (N1).
        playerService.derivePlayerId.mockImplementation(
            jest.requireActual('../../services/player/publicId').derivePlayerId
        );
        // Per-session auth secret minted into room:created/joined/reconnected (N1).
        playerService.mintSessionAuthSecret.mockResolvedValue('ab'.repeat(32));

        mockSocket = {
            id: 'socket-1',
            sessionId: 'session-1',
            roomCode: null,
            on: jest.fn((event, handler) => {
                if (!eventHandlers) eventHandlers = {};
                eventHandlers[event] = handler;
            }),
            emit: jest.fn(),
            join: jest.fn(),
            leave: jest.fn(),
            to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        };

        mockIo = {
            to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        };

        eventHandlers = {};

        // Default service mocks - updated for new API
        roomService.createRoom.mockResolvedValue({
            room: { code: 'test-room', roomId: 'test-room', settings: {} },
            player: { sessionId: 'session-1', nickname: 'Host' },
        });
        roomService.joinRoom.mockResolvedValue({
            room: { code: 'test-room', roomId: 'test-room', settings: {} },
            players: [],
            game: null,
            player: { sessionId: 'session-1', nickname: 'Player1' },
        });
        roomService.leaveRoom.mockResolvedValue({ newHostId: null });
        roomService.updateSettings.mockResolvedValue({ turnTimer: 60 });
        roomService.getRoom.mockResolvedValue({ code: 'test-room', roomId: 'test-room', settings: {} });

        gameService.getGame.mockResolvedValue(null);
        gameService.getGameStateForPlayer.mockReturnValue({});

        playerService.getPlayer.mockResolvedValue({
            sessionId: 'session-1',
            nickname: 'Player1',
            role: null,
            roomCode: null,
        });
        playerService.getPlayersInRoom.mockResolvedValue([]);
        playerService.getTeamMembers.mockResolvedValue([]);
        playerService.getRoomStats.mockResolvedValue({});
        playerService.invalidateRoomReconnectToken.mockResolvedValue(undefined);
        playerService.generateReconnectionToken.mockResolvedValue('token-123');
        playerService.getExistingReconnectionToken.mockResolvedValue(null);
        // N10: the handler now PEEKs (non-destructively) to validate roomCode /
        // room existence before the destructive consume. Both are mocked valid.
        playerService.peekRoomReconnectToken.mockResolvedValue({
            valid: true,
            tokenData: { roomCode: 'test-room', sessionId: 'session-1' },
        });
        playerService.validateRoomReconnectToken.mockResolvedValue({
            valid: true,
            tokenData: { roomCode: 'test-room', sessionId: 'session-1' },
        });
        playerService.updatePlayer.mockResolvedValue(undefined);
        botService.removeBot.mockResolvedValue(undefined);

        // Load handlers
        const roomHandlers = require('../../socket/handlers/roomHandlers');
        roomHandlers(mockIo, mockSocket);
    });

    // No resetModules - clearAllMocks in beforeEach is sufficient

    describe('room:create', () => {
        test('creates room and joins socket', async () => {
            await eventHandlers['room:create']({ roomId: 'my-game', settings: {} });

            expect(roomService.createRoom).toHaveBeenCalledWith('my-game', 'session-1', {});
            expect(mockSocket.join).toHaveBeenCalledWith('room:test-room');
            expect(mockSocket.join).toHaveBeenCalledWith('player:session-1');
            expect(mockSocket.roomCode).toBe('test-room');
        });

        test('emits room:created on success', async () => {
            await eventHandlers['room:create']({ roomId: 'my-game', settings: {} });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:created', expect.any(Object));
        });

        test('emits room:created with fallback stats when getRoomStats fails', async () => {
            roomService.createRoom.mockResolvedValue({
                room: { code: 'fail-room', roomId: 'fail-room', settings: {} },
                player: { sessionId: 'session-1', nickname: 'Host' },
            });
            // getRoomStats failure should not prevent room creation
            playerService.getRoomStats.mockRejectedValue(new Error('Stats failed'));

            await eventHandlers['room:create']({ roomId: 'fail-room', settings: {} });

            // Room creation succeeds with fallback stats
            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:created',
                expect.objectContaining({
                    room: expect.objectContaining({ code: 'fail-room' }),
                    stats: expect.objectContaining({ totalPlayers: 1 }),
                })
            );
        });

        test('emits room:error on failure', async () => {
            roomService.createRoom.mockRejectedValue(new Error('Creation failed'));

            await eventHandlers['room:create']({ roomId: 'my-game', settings: {} });

            // sanitizeErrorForClient returns generic message for unsafe error codes
            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({
                    code: expect.any(String),
                })
            );
        });

        test('creates room with custom settings', async () => {
            await eventHandlers['room:create']({
                roomId: 'custom-game',
                settings: { turnTimer: 90, allowSpectators: false },
            });

            expect(roomService.createRoom).toHaveBeenCalledWith('custom-game', 'session-1', {
                turnTimer: 90,
                allowSpectators: false,
            });
        });
    });

    describe('room:join', () => {
        test('joins room and emits room:joined', async () => {
            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(roomService.joinRoom).toHaveBeenCalledWith('test-room', 'session-1', 'Player1');
            expect(mockSocket.join).toHaveBeenCalledWith('room:test-room');
            expect(mockSocket.emit).toHaveBeenCalledWith('room:joined', expect.any(Object));
        });

        test('invalidates reconnection token on join', async () => {
            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(playerService.invalidateRoomReconnectToken).toHaveBeenCalledWith('session-1');
        });

        test('sends spymaster view if player is spymaster with active game', async () => {
            // Performance fix: game now includes types directly (from getGameStateForPlayer)
            // instead of re-fetching via getGame
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'test-room', roomId: 'test-room' },
                players: [],
                game: { gameOver: false, types: ['red', 'blue', 'neutral'] },
                player: { role: 'spymaster' },
            });

            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: ['red', 'blue', 'neutral'],
            });
        });

        test('sends spymaster view with cardScores when joining match mode game', async () => {
            const matchTypes = ['red', 'blue', 'neutral', 'assassin', 'red'];
            const matchScores = [1, 2, 1, -3, 3];
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'test-room', roomId: 'test-room' },
                players: [],
                game: {
                    gameOver: false,
                    gameMode: 'match',
                    types: matchTypes,
                    cardScores: matchScores,
                },
                player: { role: 'spymaster' },
            });

            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: matchTypes,
                cardScores: matchScores,
            });
        });

        test('sends timer:status on join', async () => {
            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(mockSocket.emit).toHaveBeenCalledWith('timer:status', expect.any(Object));
        });

        test('emits room:playerReconnected for returning player', async () => {
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'test-room', roomId: 'test-room' },
                players: [],
                game: null,
                player: {
                    sessionId: 'session-1',
                    nickname: 'Player1',
                    team: 'red',
                },
                isReconnecting: true,
            });

            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(mockSocket.to().emit).toHaveBeenCalledWith('room:playerReconnected', expect.any(Object));
        });

        test('emits room:playerJoined for new player', async () => {
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'test-room', roomId: 'test-room' },
                players: [],
                game: null,
                player: { nickname: 'Player1' },
                isReconnecting: false,
            });

            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Player1' });

            expect(mockSocket.to().emit).toHaveBeenCalledWith('room:playerJoined', expect.any(Object));
        });

        test('never emits the host sessionId to a joiner: room is projected to hostPlayerId (R1)', async () => {
            const { toPublicRoom } = jest.requireActual('../../services/room/publicRoom');
            const { derivePlayerId } = jest.requireActual('../../services/player/publicId');
            roomService.toPublicRoom.mockImplementation(toPublicRoom);
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'test-room', roomId: 'test-room', hostSessionId: 'host-secret-session', settings: {} },
                players: [],
                game: null,
                player: { sessionId: 'session-1', nickname: 'Peer', roomCode: 'test-room' },
                isReconnecting: false,
            });
            playerService.getRoomStats.mockResolvedValue({});
            playerService.invalidateRoomReconnectToken.mockResolvedValue(undefined);

            await eventHandlers['room:join']({ roomId: 'test-room', nickname: 'Peer' });

            const joined = mockSocket.emit.mock.calls.find((c) => c[0] === 'room:joined');
            expect(joined).toBeDefined();
            expect(joined[1].room.hostPlayerId).toBe(derivePlayerId('host-secret-session'));
            expect(joined[1].room).not.toHaveProperty('hostSessionId');
            expect(JSON.stringify(joined[1].room)).not.toContain('host-secret-session');
        });

        test('leaves the previous room (socket rooms + departure broadcast) on a cross-room join (R5)', async () => {
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'room-b', roomId: 'room-b', settings: {} },
                players: [],
                game: null,
                player: { sessionId: 'session-1', nickname: 'Mover', roomCode: 'room-b' },
                isReconnecting: false,
                previousRoom: { code: 'room-a', newHostId: null, roomDeleted: false },
            });
            playerService.getRoomStats.mockResolvedValue({});
            playerService.getPlayersInRoom.mockResolvedValue([]);
            playerService.invalidateRoomReconnectToken.mockResolvedValue(undefined);

            await eventHandlers['room:join']({ roomId: 'room-b', nickname: 'Mover' });

            expect(mockSocket.leave).toHaveBeenCalledWith('room:room-a');
            expect(mockSocket.leave).toHaveBeenCalledWith('spectators:room-a');
            expect(mockSocket.join).toHaveBeenCalledWith('room:room-b');
            expect(mockIo.to).toHaveBeenCalledWith('room:room-a');
            const emitted = mockIo.to.mock.results.flatMap((r) => r.value.emit.mock.calls);
            expect(emitted).toEqual(
                expect.arrayContaining([
                    [
                        'room:playerLeft',
                        expect.objectContaining({ playerId: playerService.derivePlayerId('session-1') }),
                    ],
                ])
            );
        });

        test('still emits room:joined when token invalidation fails (non-critical)', async () => {
            roomService.joinRoom.mockResolvedValue({
                room: { code: 'fail-room', roomId: 'fail-room' },
                players: [],
                game: null,
                player: {},
            });
            playerService.invalidateRoomReconnectToken.mockRejectedValue(new Error('Failed'));

            await eventHandlers['room:join']({ roomId: 'fail-room', nickname: 'Player1' });

            // Token invalidation failure is caught gracefully - join still succeeds
            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:joined',
                expect.objectContaining({
                    room: expect.objectContaining({ code: 'fail-room' }),
                })
            );
        });

        test('normalizes room ID case', async () => {
            await eventHandlers['room:join']({ roomId: 'TEST-ROOM', nickname: 'Player1' });

            expect(roomService.joinRoom).toHaveBeenCalledWith('TEST-ROOM', 'session-1', 'Player1');
        });

        test('surfaces ROOM_NOT_FOUND when the failed-join limiter has not been exceeded', async () => {
            roomService.joinRoom.mockRejectedValue({ code: 'ROOM_NOT_FOUND', message: 'Room not found' });

            await eventHandlers['room:join']({ roomId: 'ghost-room', nickname: 'Player1' });

            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({ code: 'ROOM_NOT_FOUND' })
            );
        });

        test('surfaces RATE_LIMITED instead of ROOM_NOT_FOUND once the failed-join limiter is exceeded', async () => {
            // Regression: trackFailedJoinAttempt previously always resolved regardless
            // of the limiter's verdict, so repeated room-code probing never actually
            // got throttled — the client always just saw ROOM_NOT_FOUND again.
            mockJoinFailedLimiter.mockImplementation((_socket, _data, next) => next(new Error('rate limited')));
            roomService.joinRoom.mockRejectedValue({ code: 'ROOM_NOT_FOUND', message: 'Room not found' });

            await eventHandlers['room:join']({ roomId: 'ghost-room', nickname: 'Player1' });

            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({ code: 'RATE_LIMITED' })
            );
            expect(mockSocket.emit).not.toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({ code: 'ROOM_NOT_FOUND' })
            );
        });
    });

    describe('room:leave', () => {
        beforeEach(() => {
            mockSocket.roomCode = 'test-room';
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                nickname: 'Player1',
                role: null,
            });
        });

        test('leaves room and clears roomCode', async () => {
            await eventHandlers['room:leave']();

            expect(roomService.leaveRoom).toHaveBeenCalledWith('test-room', 'session-1');
            expect(mockSocket.leave).toHaveBeenCalledWith('room:test-room');
            expect(mockSocket.roomCode).toBe(null);
        });

        test('invalidates reconnection token on leave', async () => {
            await eventHandlers['room:leave']();

            expect(playerService.invalidateRoomReconnectToken).toHaveBeenCalledWith('session-1');
        });

        test('notifies room of player leaving', async () => {
            await eventHandlers['room:leave']();

            expect(mockIo.to).toHaveBeenCalledWith('room:test-room');
            expect(mockIo.to().emit).toHaveBeenCalledWith('room:playerLeft', expect.any(Object));
        });

        test('does nothing when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['room:leave']();

            expect(roomService.leaveRoom).not.toHaveBeenCalled();
        });

        test('handles error gracefully', async () => {
            roomService.leaveRoom.mockRejectedValue(new Error('Leave failed'));

            await eventHandlers['room:leave']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });
    });

    describe('room:settings', () => {
        beforeEach(() => {
            mockSocket.roomCode = 'test-room';
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                isHost: true,
            });
        });

        test('updates settings and broadcasts', async () => {
            await eventHandlers['room:settings']({ turnTimer: 90 });

            expect(roomService.updateSettings).toHaveBeenCalledWith('test-room', 'session-1', { turnTimer: 90 });
            expect(mockIo.to).toHaveBeenCalledWith('room:test-room');
            expect(mockIo.to().emit).toHaveBeenCalledWith('room:settingsUpdated', expect.any(Object));
        });

        test('throws error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['room:settings']({ turnTimer: 60 });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('broadcasts updated settings to room', async () => {
            await eventHandlers['room:settings']({ turnTimer: 60 });

            expect(mockIo.to).toHaveBeenCalledWith('room:test-room');
            expect(mockIo.to().emit).toHaveBeenCalledWith('room:settingsUpdated', expect.any(Object));
        });
    });

    describe('room:resync', () => {
        beforeEach(() => {
            mockSocket.roomCode = 'test-room';
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                nickname: 'Player1',
                role: null,
            });
        });

        test('sends full room state', async () => {
            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:resynced',
                expect.objectContaining({
                    room: expect.any(Object),
                    players: expect.any(Array),
                    you: expect.any(Object),
                })
            );
            // game can be null or object
            const resyncCall = mockSocket.emit.mock.calls.find((c) => c[0] === 'room:resynced');
            expect(resyncCall[1]).toHaveProperty('game');
        });

        test('includes game state if exists', async () => {
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                currentTurn: 'red',
            });
            gameService.getGameStateForPlayer.mockReturnValue({
                currentTurn: 'red',
                words: ['word1', 'word2'],
            });

            await eventHandlers['room:resync']();

            expect(gameService.getGameStateForPlayer).toHaveBeenCalled();
        });

        test('throws error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('throws error when room not found', async () => {
            roomService.getRoom.mockResolvedValue(null);

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('throws error when player not found', async () => {
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('sends spymaster view for spymaster with active game', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                types: ['red', 'blue'],
            });

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', expect.any(Object));
        });

        test('handles timeout error gracefully', async () => {
            const timeoutError = new Error('Timed out');
            (timeoutError as any).code = 'OPERATION_TIMEOUT';
            roomService.getRoom.mockRejectedValue(timeoutError);

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', {
                code: expect.any(String),
                message: expect.any(String),
            });
        });
    });

    describe('room:getReconnectionToken', () => {
        beforeEach(() => {
            mockSocket.roomCode = 'test-room';
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                nickname: 'Player1',
            });
        });

        test('returns existing token if available', async () => {
            playerService.getExistingReconnectionToken.mockResolvedValue('existing-token');

            await eventHandlers['room:getReconnectionToken']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:reconnectionToken', {
                token: 'existing-token',
                sessionId: 'session-1',
                roomCode: 'test-room',
            });
        });

        test('generates new token if none exists', async () => {
            playerService.getExistingReconnectionToken.mockResolvedValue(null);
            playerService.generateReconnectionToken.mockResolvedValue('new-token');

            await eventHandlers['room:getReconnectionToken']();

            expect(playerService.generateReconnectionToken).toHaveBeenCalledWith('session-1');
            expect(mockSocket.emit).toHaveBeenCalledWith('room:reconnectionToken', {
                token: 'new-token',
                sessionId: 'session-1',
                roomCode: 'test-room',
            });
        });

        test('throws error when not in a room', async () => {
            mockSocket.roomCode = null;
            playerService.getPlayer.mockResolvedValue(null);

            await eventHandlers['room:getReconnectionToken']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('throws error when token generation fails', async () => {
            playerService.getExistingReconnectionToken.mockResolvedValue(null);
            playerService.generateReconnectionToken.mockResolvedValue(null);

            await eventHandlers['room:getReconnectionToken']();

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', {
                code: 'SERVER_ERROR',
                message: 'An unexpected error occurred',
            });
        });
    });

    describe('room:reconnect', () => {
        // FIX: Use valid 64-character hex tokens for Zod schema validation
        const validToken = 'a'.repeat(64);

        test('reconnects with valid token', async () => {
            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(playerService.validateRoomReconnectToken).toHaveBeenCalledWith(validToken, 'session-1');
            expect(mockSocket.join).toHaveBeenCalledWith('room:test-room');
            expect(mockSocket.emit).toHaveBeenCalledWith('room:reconnected', expect.any(Object));
        });

        test('throws error when data is null', async () => {
            await eventHandlers['room:reconnect'](null);

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('throws error when token is invalid', async () => {
            // Invalid token is detected at the non-destructive peek (N10).
            playerService.peekRoomReconnectToken.mockResolvedValue({
                valid: false,
                reason: 'Token expired',
            });

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', {
                code: expect.any(String),
                message: expect.stringContaining('Token expired'),
            });
        });

        test('throws error when room code mismatch (without consuming the token — N10)', async () => {
            // The roomCode check now runs against the PEEK result, before consume.
            playerService.peekRoomReconnectToken.mockResolvedValue({
                valid: true,
                tokenData: { roomCode: 'other-room', sessionId: 'session-1' },
            });

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', {
                code: expect.any(String),
                message: expect.stringContaining('does not match'),
            });
            // The single-use token must NOT have been consumed on a benign mismatch.
            expect(playerService.validateRoomReconnectToken).not.toHaveBeenCalled();
        });

        test('throws error when room not found', async () => {
            roomService.getRoom.mockResolvedValue(null);

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:error', expect.any(Object));
        });

        test('updates player connected status', async () => {
            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: 'valid-token',
            });

            expect(playerService.updatePlayer).toHaveBeenCalledWith('session-1', {
                connected: true,
                lastSeen: expect.any(Number),
            });
        });

        test('notifies room of player reconnection', async () => {
            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: 'valid-token',
            });

            expect(mockSocket.to().emit).toHaveBeenCalledWith('room:playerReconnected', expect.any(Object));
        });

        test('sends spymaster view for spymaster with active game', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Player1',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                types: ['red', 'blue'],
            });

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: 'valid-token',
            });

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', expect.any(Object));
        });

        test('handles timeout error gracefully', async () => {
            const timeoutError = new Error('Timed out');
            (timeoutError as any).code = 'OPERATION_TIMEOUT';
            playerService.validateRoomReconnectToken.mockRejectedValue(timeoutError);

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: 'valid-token',
            });

            // createPreRoomHandler catches and emits sanitized error
            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({
                    code: expect.any(String),
                })
            );
        });

        test('evicts a stand-in bot occupying the reconnecting player seat and warns the room', async () => {
            // A bot took this player's team+role while they were disconnected
            // (grace window) — reconnecting must reclaim precedence over it.
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Player1',
                team: 'red',
                role: 'spymaster',
            });
            playerService.getTeamMembers.mockResolvedValue([
                {
                    sessionId: 'bot-1',
                    nickname: 'StandInBot',
                    team: 'red',
                    role: 'spymaster',
                    isBot: true,
                    connected: true,
                },
            ]);

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(botService.removeBot).toHaveBeenCalledWith('test-room', 'bot-1');
            expect(mockIo.to().emit).toHaveBeenCalledWith(
                'room:warning',
                expect.objectContaining({ code: 'BOT_SEAT_RECLAIMED', team: 'red' })
            );
        });

        test('moves the returning player off a seat a connected human now holds and tells the room (R4)', async () => {
            const returning = { sessionId: 'session-1', nickname: 'Player1', team: 'red', role: 'spymaster' };
            playerService.getPlayer.mockResolvedValue(returning);
            playerService.getTeamMembers.mockResolvedValue([]);
            playerService.resolveReconnectSeatConflict.mockResolvedValue({
                player: { ...returning, role: 'observer' },
                demotedFrom: 'spymaster',
                heldBy: 'Bea',
            });

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(playerService.resolveReconnectSeatConflict).toHaveBeenCalledWith('session-1', expect.any(Boolean));
            // The reconnecting client is told its NEW role…
            expect(playerService.toSelfPlayer).toHaveBeenCalledWith(expect.objectContaining({ role: 'observer' }));
            // …and the room gets the role change plus a warning naming the holder.
            expect(mockIo.to().emit).toHaveBeenCalledWith('player:updated', {
                playerId: expect.stringMatching(/^[0-9a-f]{16}$/),
                changes: { role: 'observer' },
            });
            expect(mockIo.to().emit).toHaveBeenCalledWith(
                'room:warning',
                expect.objectContaining({
                    code: 'SEAT_TAKEN_ON_RECONNECT',
                    team: 'red',
                    role: 'spymaster',
                    heldBy: 'Bea',
                    nickname: 'Player1',
                })
            );
        });

        test('a failing seat-conflict check does not fail the reconnect', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Player1',
                team: 'red',
                role: 'spymaster',
            });
            playerService.getTeamMembers.mockResolvedValue([]);
            playerService.resolveReconnectSeatConflict.mockRejectedValue(new Error('redis down'));

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(mockSocket.emit).toHaveBeenCalledWith('room:reconnected', expect.any(Object));
        });

        test('does not touch a disconnected bot record, or a bot on a different role', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Player1',
                team: 'red',
                role: 'spymaster',
            });
            playerService.getTeamMembers.mockResolvedValue([
                { sessionId: 'bot-1', nickname: 'Idle', team: 'red', role: 'spymaster', isBot: true, connected: false },
                {
                    sessionId: 'bot-2',
                    nickname: 'OtherRole',
                    team: 'red',
                    role: 'clicker',
                    isBot: true,
                    connected: true,
                },
            ]);

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(botService.removeBot).not.toHaveBeenCalled();
        });

        test('does not attempt eviction for a spectator (no team/role)', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                nickname: 'Player1',
                team: null,
                role: null,
            });

            await eventHandlers['room:reconnect']({
                code: 'test-room',
                reconnectionToken: validToken,
            });

            expect(playerService.getTeamMembers).not.toHaveBeenCalled();
            expect(botService.removeBot).not.toHaveBeenCalled();
        });
    });

    describe('Helper functions (via indirect testing)', () => {
        beforeEach(() => {
            mockSocket.roomCode = 'test-room';
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                nickname: 'Player1',
                role: null,
            });
        });

        test('sendTimerStatus skips when no timer active', async () => {
            // Mock getSocketFunctions to return null timer status
            getSocketFunctions.mockReturnValue({
                getTimerStatus: jest.fn().mockResolvedValue(null),
            });

            await eventHandlers['room:resync']();

            // Should not emit timer:status when no timer
            const timerStatusCalls = mockSocket.emit.mock.calls.filter((call) => call[0] === 'timer:status');
            expect(timerStatusCalls.length).toBe(0);
        });

        test('sendSpymasterViewIfNeeded does nothing for non-spymaster', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'clicker',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
            });

            await eventHandlers['room:resync']();

            const spymasterViewCalls = mockSocket.emit.mock.calls.filter((call) => call[0] === 'game:spymasterView');
            expect(spymasterViewCalls.length).toBe(0);
        });

        test('sendSpymasterViewIfNeeded does nothing when game is over', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: true,
                types: ['red', 'blue'],
            });

            await eventHandlers['room:resync']();

            const spymasterViewCalls = mockSocket.emit.mock.calls.filter((call) => call[0] === 'game:spymasterView');
            expect(spymasterViewCalls.length).toBe(0);
        });

        test('sendSpymasterViewIfNeeded includes cardScores for match mode', async () => {
            const matchTypes = ['red', 'blue', 'neutral', 'assassin', 'red'];
            const matchScores = [1, 2, 1, -3, 3];
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                gameMode: 'match',
                types: matchTypes,
                cardScores: matchScores,
            });

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: matchTypes,
                cardScores: matchScores,
            });
        });

        test('sendSpymasterViewIfNeeded excludes cardScores for classic mode', async () => {
            const classicTypes = ['red', 'blue', 'neutral'];
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'spymaster',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                gameMode: 'classic',
                types: classicTypes,
                cardScores: [1, 1, 1], // shouldn't happen, but verify it's not sent
            });

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: classicTypes,
            });
        });

        test('sendSpymasterViewIfNeeded excludes cardScores for duet mode', async () => {
            const duetTypes = ['red', 'green', 'neutral'];
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                role: 'spymaster',
                team: 'red',
            });
            gameService.getGame.mockResolvedValue({
                gameOver: false,
                gameMode: 'duet',
                types: duetTypes,
            });

            await eventHandlers['room:resync']();

            expect(mockSocket.emit).toHaveBeenCalledWith('game:spymasterView', {
                types: duetTypes,
            });
        });
    });

    describe('room:create edge cases', () => {
        test('normalizes room ID to lowercase in socket.roomCode', async () => {
            roomService.createRoom.mockResolvedValue({
                room: { code: 'mygame', roomId: 'MyGame', settings: {} },
                player: { sessionId: 'session-1', nickname: 'Host', isHost: true },
            });

            await eventHandlers['room:create']({ roomId: 'MyGame', settings: {} });

            expect(mockSocket.roomCode).toBe('mygame');
        });
    });

    describe('room:settings edge cases', () => {
        test('handles settings update error', async () => {
            playerService.getPlayer.mockResolvedValue({
                sessionId: 'session-1',
                roomCode: 'test-room',
                isHost: true,
            });
            roomService.updateSettings.mockRejectedValue(new Error('Update failed'));

            await eventHandlers['room:settings']({ turnTimer: 90 });

            expect(mockSocket.emit).toHaveBeenCalledWith(
                'room:error',
                expect.objectContaining({
                    message: 'An unexpected error occurred',
                })
            );
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
