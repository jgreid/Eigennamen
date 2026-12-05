/**
 * R4: a reconnecting human whose team-bound seat another connected human took
 * while they were away is moved off it (player/mutations.ts
 * resolveReconnectSeatConflict), so a team never ends up with two holders of
 * one seat after a reconnect.
 */

const mockRedis = {
    get: jest.fn(),
    set: jest.fn().mockResolvedValue('OK'),
    eval: jest.fn(),
    sMembers: jest.fn().mockResolvedValue([]),
    expire: jest.fn().mockResolvedValue(1),
};

jest.mock('../../config/redis', () => ({
    getRedis: () => mockRedis,
}));

jest.mock('../../utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
}));

jest.mock('../../services/playerService', () => ({
    getPlayer: jest.fn(),
    updatePlayer: jest.fn(),
    getTeamMembers: jest.fn(),
}));

const { resolveReconnectSeatConflict } = require('../../services/player/mutations');
const { getPlayer, getTeamMembers } = require('../../services/playerService');

function player(overrides: Record<string, unknown>) {
    return {
        sessionId: 'returning-session',
        roomCode: 'ROOM1',
        nickname: 'Ada',
        team: 'red',
        role: 'spymaster',
        isHost: false,
        isBot: false,
        connected: true,
        lastSeen: 1,
        ...overrides,
    };
}

/** Make setRole.lua succeed, echoing the requested role. */
function luaSetsRole() {
    mockRedis.eval.mockImplementation((_script: string, opts: { arguments: string[] }) =>
        Promise.resolve(JSON.stringify({ success: true, player: player({ role: opts.arguments[0] }), oldRole: 'x' }))
    );
}

describe('resolveReconnectSeatConflict (R4)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        luaSetsRole();
    });

    test('moves a returning spymaster to observer when a connected human took the seat mid-game', async () => {
        const me = player({});
        getPlayer.mockResolvedValue(me);
        getTeamMembers.mockResolvedValue([me, player({ sessionId: 'taker', nickname: 'Bea', connected: true })]);

        const result = await resolveReconnectSeatConflict('returning-session', true);

        expect(result).toEqual(
            expect.objectContaining({ demotedFrom: 'spymaster', heldBy: 'Bea', player: expect.any(Object) })
        );
        expect(result.player.role).toBe('observer');
        expect(mockRedis.eval.mock.calls[0][1].arguments[0]).toBe('observer');
    });

    test('moves a returning spymaster to spectator when no game is live', async () => {
        const me = player({});
        getPlayer.mockResolvedValue(me);
        getTeamMembers.mockResolvedValue([me, player({ sessionId: 'taker', nickname: 'Bea' })]);

        const result = await resolveReconnectSeatConflict('returning-session', false);

        expect(result.player.role).toBe('spectator');
    });

    test('moves a returning clicker to spectator, never to a full-board role', async () => {
        const me = player({ role: 'clicker' });
        getPlayer.mockResolvedValue(me);
        getTeamMembers.mockResolvedValue([me, player({ sessionId: 'taker', role: 'clicker', nickname: 'Bea' })]);

        const result = await resolveReconnectSeatConflict('returning-session', true);

        expect(result.demotedFrom).toBe('clicker');
        expect(result.player.role).toBe('spectator');
    });

    test.each([
        ['a disconnected human', { connected: false }],
        ['a bot (evicted separately, P1-7)', { isBot: true }],
        ['a different role', { role: 'clicker' }],
    ])('leaves the seat alone when the other holder is %s', async (_label, other) => {
        const me = player({});
        getPlayer.mockResolvedValue(me);
        getTeamMembers.mockResolvedValue([me, player({ sessionId: 'other', ...other })]);

        await expect(resolveReconnectSeatConflict('returning-session', true)).resolves.toBeNull();
        expect(mockRedis.eval).not.toHaveBeenCalled();
    });

    test.each([
        ['a spectator', { role: 'spectator' }],
        ['an observer', { role: 'observer' }],
        ['teamless', { team: null }],
        ['a bot', { isBot: true }],
    ])('does nothing for a returning player who is %s', async (_label, overrides) => {
        getPlayer.mockResolvedValue(player(overrides));
        getTeamMembers.mockResolvedValue([player({ sessionId: 'taker' })]);

        await expect(resolveReconnectSeatConflict('returning-session', true)).resolves.toBeNull();
        expect(mockRedis.eval).not.toHaveBeenCalled();
    });

    test('returns null for a missing player', async () => {
        getPlayer.mockResolvedValue(null);
        await expect(resolveReconnectSeatConflict('gone', true)).resolves.toBeNull();
    });
});
