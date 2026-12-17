/**
 * The player and room twins (redisEmulator/twins/playerTwins.ts, roomTwins.ts)
 * against the real Lua scripts, case by case: every reply branch, the seat and
 * team-emptiness checks, R4/P0-1 role demotion on a team switch, host transfer,
 * and the Lua-truthiness edges (JSON null is truthy, '' is truthy). Same
 * comparison as luaTwinsSmall.test.ts.
 */
process.env['REDIS_URL'] = 'memory';

import type { TwinSeed, TwinSuite } from '../helpers/twinParity';

import { connectRedis, disconnectRedis, getRedis } from '../../config/redis';
import * as scripts from '../../scripts';
import * as playerTwins from '../../redisEmulator/twins/playerTwins';
import * as roomTwins from '../../redisEmulator/twins/roomTwins';
import { describeTwinCases } from '../helpers/twinParity';

const CONNECT_TIMEOUT_MS = 20000;
const NOW = '1700000000000';
const ROOM = 'R1';
const P = `room:${ROOM}:players`;

interface PlayerSeed {
    id: string;
    team?: string | null;
    role?: string | null;
    connected?: unknown;
    ttl?: number;
    extra?: Record<string, unknown>;
}

/** Seeds player records, the room member set and team sets. */
const seedPlayers =
    (players: PlayerSeed[], room: Record<string, unknown> | null = { code: ROOM, hostSessionId: 's1' }): TwinSeed =>
    async (r) => {
        if (room) await r.set(`room:${ROOM}`, JSON.stringify(room), { EX: 3000 });
        for (const p of players) {
            const record: Record<string, unknown> = {
                sessionId: p.id,
                roomCode: ROOM,
                nickname: `nick-${p.id}`,
                connected: true,
                isHost: p.id === 's1',
                ...p.extra,
            };
            if (p.team !== undefined) record['team'] = p.team;
            if (p.role !== undefined) record['role'] = p.role;
            if (p.connected !== undefined) record['connected'] = p.connected;
            await r.set(`player:${p.id}`, JSON.stringify(record), { EX: p.ttl ?? 900 });
            await r.sAdd(P, p.id);
            if (typeof p.team === 'string') await r.sAdd(`room:${ROOM}:team:${p.team}`, p.id);
        }
    };

const both =
    (...seeds: TwinSeed[]): TwinSeed =>
    async (r) => {
        for (const s of seeds) await s(r);
    };
const corruptPlayer: TwinSeed = (r) => r.set('player:s1', '{nope');

const playerSuites: TwinSuite[] = [
    {
        label: 'updatePlayer',
        script: scripts.UPDATE_PLAYER_SCRIPT,
        twin: playerTwins.updatePlayerTwin,
        cases: [
            {
                name: 'merges updates, nulls included',
                seed: seedPlayers([{ id: 's1', team: 'red', role: 'clicker' }]),
                keys: ['player:s1'],
                argv: ['{"nickname":"Zed","team":null,"connected":false}', '600', NOW],
            },
            {
                name: 'defaults and TIME fallback',
                seed: seedPlayers([{ id: 's1' }]),
                serverClock: true,
                keys: ['player:s1'],
                argv: ['{"nickname":"Zed"}'],
            },
            {
                name: 'corrupt updates',
                seed: seedPlayers([{ id: 's1' }]),
                keys: ['player:s1'],
                argv: ['not json', '600', NOW],
            },
            { name: 'corrupt player', seed: corruptPlayer, keys: ['player:s1'], argv: ['{}', '600', NOW] },
            { name: 'missing', keys: ['player:s1'], argv: ['{}', '600', NOW] },
        ],
    },
    {
        label: 'setRole',
        script: scripts.SET_ROLE_SCRIPT,
        twin: playerTwins.setRoleTwin,
        cases: [
            {
                name: 'takes a free seat',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'spectator' },
                    { id: 's2', team: 'blue', role: 'spymaster' },
                ]),
                keys: ['player:s1', P],
                argv: ['spymaster', 's1', '600', NOW],
            },
            {
                name: 'seat held by a connected teammate',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'spectator' },
                    { id: 's2', team: 'red', role: 'spymaster' },
                ]),
                keys: ['player:s1', P],
                argv: ['spymaster', 's1', '600', NOW],
            },
            {
                name: 'seat held by a disconnected teammate is takeable (R4)',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'spectator' },
                    { id: 's2', team: 'red', role: 'clicker', connected: false },
                ]),
                keys: ['player:s1', P],
                argv: ['clicker', 's1', '600', NOW],
            },
            {
                name: 'null connected counts as connected (Lua truthiness)',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'spectator' },
                    { id: 's2', team: 'red', role: 'advisor', connected: null },
                ]),
                keys: ['player:s1', P],
                argv: ['advisor', 's1', '600', NOW],
            },
            {
                name: 'corrupt and missing members are skipped',
                serverClock: true,
                seed: both(seedPlayers([{ id: 's1', team: 'blue', role: 'observer' }]), async (r) => {
                    await r.sAdd(P, ['s8', 's9']);
                    await r.set('player:s8', '{bad');
                }),
                keys: ['player:s1', P],
                argv: ['clicker', 's1', '', ''],
            },
            {
                name: 'no team',
                seed: seedPlayers([{ id: 's1', team: null, role: 'spectator' }]),
                keys: ['player:s1', P],
                argv: ['clicker', 's1', '600', NOW],
            },
            {
                name: 'non-team role needs no team',
                seed: seedPlayers([{ id: 's1', team: null, role: 'spectator' }]),
                keys: ['player:s1', P],
                argv: ['observer', 's1', '600', NOW],
            },
            {
                name: 'invalid role',
                seed: seedPlayers([{ id: 's1', team: 'red' }]),
                keys: ['player:s1', P],
                argv: ['captain', 's1'],
            },
            { name: 'corrupt', seed: corruptPlayer, keys: ['player:s1', P], argv: ['observer', 's1'] },
            { name: 'missing', keys: ['player:s1', P], argv: ['observer', 's1'] },
        ],
    },
    {
        label: 'safeTeamSwitch',
        script: scripts.SAFE_TEAM_SWITCH_SCRIPT,
        twin: playerTwins.safeTeamSwitchTwin,
        cases: [
            {
                name: 'switch demotes a team role',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'spymaster' },
                    { id: 's2', team: 'red', role: 'clicker' },
                ]),
                keys: ['player:s1'],
                argv: ['blue', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'last connected member cannot leave',
                seed: seedPlayers([
                    { id: 's1', team: 'red', role: 'clicker' },
                    { id: 's2', team: 'red', connected: false },
                ]),
                keys: ['player:s1'],
                argv: ['blue', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'without the check the team may empty (set deleted)',
                seed: seedPlayers([{ id: 's1', team: 'red', role: 'observer' }]),
                keys: ['player:s1'],
                argv: ['blue', 's1', '600', NOW, 'false', ROOM],
            },
            {
                name: 'leave to no team',
                seed: seedPlayers([
                    { id: 's1', team: 'blue', role: 'advisor' },
                    { id: 's2', team: 'blue' },
                ]),
                keys: ['player:s1'],
                argv: ['__NULL__', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'same team keeps the role',
                seed: seedPlayers([{ id: 's1', team: 'red', role: 'spymaster' }]),
                keys: ['player:s1'],
                argv: ['red', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'null team to no team still demotes (cjson.null ~= nil)',
                serverClock: true,
                seed: seedPlayers([{ id: 's1', team: null, role: 'clicker' }]),
                keys: ['player:s1'],
                argv: ['__NULL__', 's1', '', '', 'true', ROOM],
            },
            {
                name: 'teamless joins a team',
                seed: seedPlayers([{ id: 's1', role: 'spectator' }]),
                keys: ['player:s1'],
                argv: ['red', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'invalid team',
                seed: seedPlayers([{ id: 's1', team: 'red' }]),
                keys: ['player:s1'],
                argv: ['green', 's1', '600', NOW, 'true', ROOM],
            },
            {
                name: 'corrupt',
                seed: corruptPlayer,
                keys: ['player:s1'],
                argv: ['red', 's1', '600', NOW, 'true', ROOM],
            },
            { name: 'missing', keys: ['player:s1'], argv: ['red', 's1', '600', NOW, 'true', ROOM] },
        ],
    },
    {
        label: 'atomicCleanupDisconnectedPlayer',
        script: scripts.ATOMIC_CLEANUP_DISCONNECTED_PLAYER_SCRIPT,
        twin: playerTwins.atomicCleanupDisconnectedPlayerTwin,
        cases: [
            {
                name: 'removes a disconnected player',
                seed: both(
                    seedPlayers([
                        { id: 's1', team: 'red', connected: false },
                        { id: 's2', team: 'red' },
                    ]),
                    (r) => r.set('session:s1:socket', 'sock', { EX: 60 })
                ),
                keys: ['player:s1'],
                argv: ['s1'],
            },
            {
                name: 'reconnected player is kept',
                seed: seedPlayers([{ id: 's1', team: 'red' }]),
                keys: ['player:s1'],
                argv: ['s1'],
            },
            {
                name: 'null connected is truthy',
                seed: seedPlayers([{ id: 's1', connected: null }]),
                keys: ['player:s1'],
                argv: ['s1'],
            },
            { name: 'corrupt is deleted', seed: corruptPlayer, keys: ['player:s1'], argv: ['s1'] },
            { name: 'missing', keys: ['player:s1'], argv: ['s1'] },
        ],
    },
];

const room = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ code: ROOM, hostSessionId: 's1', status: 'waiting', settings: { turnTimer: 60 }, ...extra });

const roomSuites: TwinSuite[] = [
    {
        label: 'atomicCreateRoom',
        script: scripts.ATOMIC_CREATE_ROOM_SCRIPT,
        twin: roomTwins.atomicCreateRoomTwin,
        cases: [
            {
                name: 'creates room with host player, clearing stale members',
                seed: (r) => r.sAdd(P, ['ghost']),
                keys: [`room:${ROOM}`, P, 'player:s1'],
                argv: [room(), '3000', '{"sessionId":"s1"}', '900', 's1'],
            },
            { name: 'room only', keys: [`room:${ROOM}`, P], argv: [room()] },
            {
                name: 'bad player ttl skips the player',
                keys: [`room:${ROOM}`, P, 'player:s1'],
                argv: [room(), '3000', '{}', 'x', 's1'],
            },
            {
                name: 'existing room',
                seed: (r) => r.set(`room:${ROOM}`, room({ status: 'playing' }), { EX: 50 }),
                keys: [`room:${ROOM}`, P, 'player:s1'],
                argv: [room(), '3000', '{}', '900', 's1'],
            },
        ],
    },
    {
        label: 'atomicJoin',
        script: scripts.ATOMIC_JOIN_SCRIPT,
        twin: roomTwins.atomicJoinTwin,
        cases: [
            {
                name: 'joins and follows the room ttl',
                seed: seedPlayers([{ id: 's1' }]),
                keys: [P, `room:${ROOM}`],
                argv: ['4', 's2', '{"sessionId":"s2"}', 'player:s2', '900'],
            },
            {
                name: 'empty player data still joins',
                seed: seedPlayers([{ id: 's1' }]),
                keys: [P, `room:${ROOM}`],
                argv: ['4', 's2', '', 'player:s2'],
            },
            {
                name: 'room without ttl leaves the set alone',
                seed: async (r) => {
                    await r.set(`room:${ROOM}`, room());
                    await r.sAdd(P, 's1');
                    await r.expire(P, 77);
                },
                keys: [P, `room:${ROOM}`],
                argv: ['', 's2', '{}', 'player:s2', ''],
            },
            {
                name: 'full',
                seed: seedPlayers([{ id: 's1' }, { id: 's2' }]),
                keys: [P, `room:${ROOM}`],
                argv: ['2', 's3', '{}', 'player:s3', '900'],
            },
            {
                name: 'already a member',
                seed: seedPlayers([{ id: 's1' }]),
                keys: [P, `room:${ROOM}`],
                argv: ['4', 's1', '{}', 'player:s1', '900'],
            },
            { name: 'no room', keys: [P, `room:${ROOM}`], argv: ['4', 's1', '{}', 'player:s1', '900'] },
        ],
    },
    {
        label: 'atomicUpdateSettings',
        script: scripts.ATOMIC_UPDATE_SETTINGS_SCRIPT,
        twin: roomTwins.atomicUpdateSettingsTwin,
        cases: [
            {
                name: 'host updates known fields only',
                seed: (r) => r.set(`room:${ROOM}`, room(), { EX: 50 }),
                keys: [`room:${ROOM}`],
                argv: [
                    's1',
                    '{"teamNames":{"red":"Fox","blue":"Owl"},"gameMode":"duet","turnTimer":null,"evil":1}',
                    '3000',
                ],
            },
            {
                name: 'creates missing settings, default ttl',
                seed: (r) => r.set(`room:${ROOM}`, JSON.stringify({ code: ROOM, hostSessionId: 's1' })),
                keys: [`room:${ROOM}`],
                argv: ['s1', '{"allowSpectators":false}'],
            },
            {
                name: 'not host',
                seed: (r) => r.set(`room:${ROOM}`, room()),
                keys: [`room:${ROOM}`],
                argv: ['s2', '{"gameMode":"duet"}'],
            },
            {
                name: 'corrupt settings',
                seed: (r) => r.set(`room:${ROOM}`, room()),
                keys: [`room:${ROOM}`],
                argv: ['s1', '{'],
            },
            {
                name: 'corrupt room',
                seed: (r) => r.set(`room:${ROOM}`, '{'),
                keys: [`room:${ROOM}`],
                argv: ['s1', '{}'],
            },
            { name: 'no room', keys: [`room:${ROOM}`], argv: ['s1', '{}'] },
        ],
    },
    {
        label: 'hostTransfer',
        script: scripts.HOST_TRANSFER_SCRIPT,
        twin: roomTwins.hostTransferTwin,
        cases: [
            {
                name: 'transfers host keeping the room ttl',
                seed: seedPlayers([{ id: 's1' }, { id: 's2' }]),
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2', '600', NOW],
            },
            {
                name: 'room without ttl gets 24h; now defaults to 0',
                seed: both(seedPlayers([{ id: 's1' }, { id: 's2' }], null), (r) => r.set(`room:${ROOM}`, room())),
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2'],
            },
            {
                name: 'corrupt new host',
                seed: both(seedPlayers([{ id: 's1' }]), (r) => r.set('player:s2', '{')),
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2', '600', NOW],
            },
            {
                name: 'room missing',
                seed: seedPlayers([{ id: 's1' }, { id: 's2' }], null),
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2', '600', NOW],
            },
            {
                name: 'new host missing',
                seed: seedPlayers([{ id: 's1' }]),
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2', '600', NOW],
            },
            {
                name: 'old host missing',
                keys: ['player:s1', 'player:s2', `room:${ROOM}`],
                argv: ['s2', '600', NOW],
            },
        ],
    },
    {
        label: 'safeCleanupOrphans',
        script: scripts.SAFE_CLEANUP_ORPHANS_SCRIPT,
        twin: roomTwins.safeCleanupOrphansTwin,
        cases: [
            {
                name: 'removes only members without a player record',
                seed: both(
                    seedPlayers([
                        { id: 's1', team: 'red' },
                        { id: 's2', team: 'blue' },
                    ]),
                    async (r) => {
                        await r.sAdd(P, ['o1', 'o2']);
                        await r.sAdd(`room:${ROOM}:team:red`, 'o1');
                        await r.set('session:o1:socket', 'x');
                    }
                ),
                keys: [P, `room:${ROOM}:team:red`, `room:${ROOM}:team:blue`],
                argv: ['3', 'o1', 's1', 'o2'],
            },
            {
                name: 'zero count',
                seed: seedPlayers([{ id: 's1' }]),
                keys: [P, `room:${ROOM}:team:red`, `room:${ROOM}:team:blue`],
                argv: ['0', 's1'],
            },
            {
                name: 'bad count',
                keys: [P, `room:${ROOM}:team:red`, `room:${ROOM}:team:blue`],
                argv: ['many', 's1'],
            },
        ],
    },
];

describe('player and room twins match the Lua scripts on real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    describeTwinCases(getRedis, [...playerSuites, ...roomSuites]);

    it('has a suite for every twin in the modules', () => {
        const labels = [...playerSuites, ...roomSuites].map((s) => s.label + 'Twin').sort();
        expect(labels).toEqual([...Object.keys(playerTwins), ...Object.keys(roomTwins)].sort());
    });
});
