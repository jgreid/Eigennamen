/**
 * The short-script twins (redisEmulator/twins/smallTwins.ts) against the real
 * Lua scripts: each case seeds real Redis, mirrors the keyspace into the
 * emulator store, runs the script with `eval` and the twin with the same
 * KEYS/ARGV, and requires the same reply, the same keyspace and TTLs within 2s.
 * Cases cover the happy path, every early return, and the `tonumber` fallbacks.
 */
process.env['REDIS_URL'] = 'memory';

import type { TwinSeed, TwinSuite } from '../helpers/twinParity';

import { connectRedis, disconnectRedis, getRedis } from '../../config/redis';
import * as scripts from '../../scripts';
import * as twins from '../../redisEmulator/twins/smallTwins';
import * as inlineTwins from '../../redisEmulator/twins/inlineTwins';
import { DEQUEUE_CLEANUPS_SCRIPT, TRIM_CLEANUPS_SCRIPT } from '../../services/player/cleanup';
import { describeTwinCases } from '../helpers/twinParity';

const CONNECT_TIMEOUT_MS = 20000;

const player = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ sessionId: 's1', roomCode: 'ROOM1', team: 'red', nickname: 'Ann', ...extra });

const suites: TwinSuite[] = [
    {
        label: 'atomicRateLimit',
        script: scripts.ATOMIC_RATE_LIMIT_SCRIPT,
        twin: twins.atomicRateLimitTwin,
        cases: [
            { name: 'first hit sets the window', keys: ['rl:a'], argv: ['30'] },
            {
                name: 'later hit keeps the window',
                seed: (r) => r.set('rl:a', '4', { EX: 10 }),
                keys: ['rl:a'],
                argv: ['30'],
            },
            { name: 'default window', keys: ['rl:a'], argv: [] },
            { name: 'non-numeric window', keys: ['rl:a'], argv: ['soon'] },
        ],
    },
    {
        label: 'releaseLock',
        script: scripts.RELEASE_LOCK_SCRIPT,
        twin: twins.releaseLockTwin,
        cases: [
            { name: 'owner releases', seed: (r) => r.set('lock:x', 'me', { EX: 5 }), keys: ['lock:x'], argv: ['me'] },
            {
                name: 'other owner keeps it',
                seed: (r) => r.set('lock:x', 'you', { EX: 5 }),
                keys: ['lock:x'],
                argv: ['me'],
            },
            { name: 'missing lock', keys: ['lock:x'], argv: ['me'] },
        ],
    },
    {
        label: 'extendLock',
        script: scripts.EXTEND_LOCK_SCRIPT,
        twin: twins.extendLockTwin,
        cases: [
            {
                name: 'owner extends',
                seed: (r) => r.set('lock:x', 'me', { EX: 5 }),
                keys: ['lock:x'],
                argv: ['me', '60000'],
            },
            {
                name: 'other owner',
                seed: (r) => r.set('lock:x', 'you', { EX: 5 }),
                keys: ['lock:x'],
                argv: ['me', '60000'],
            },
            { name: 'zero ttl', seed: (r) => r.set('lock:x', 'me', { EX: 5 }), keys: ['lock:x'], argv: ['me', '0'] },
            { name: 'bad ttl', seed: (r) => r.set('lock:x', 'me', { EX: 5 }), keys: ['lock:x'], argv: ['me', 'x'] },
            { name: 'missing lock', keys: ['lock:x'], argv: ['me', '60000'] },
        ],
    },
    {
        label: 'invalidateToken',
        script: scripts.INVALIDATE_TOKEN_SCRIPT,
        twin: twins.invalidateTokenTwin,
        cases: [
            {
                name: 'deletes session and token',
                seed: async (r) => {
                    await r.set('reconnect:session:s1', 'tok', { EX: 300 });
                    await r.set('reconnect:token:tok', '{"sessionId":"s1"}', { EX: 300 });
                },
                keys: ['reconnect:session:s1'],
                argv: [],
            },
            { name: 'no session', keys: ['reconnect:session:s1'], argv: [] },
        ],
    },
    {
        label: 'cleanupOrphanedToken',
        script: scripts.CLEANUP_ORPHANED_TOKEN_SCRIPT,
        twin: twins.cleanupOrphanedTokenTwin,
        cases: [
            {
                name: 'player still exists',
                seed: async (r) => {
                    await r.set('reconnect:session:s1', 'tok', { EX: 300 });
                    await r.set('player:s1', player());
                },
                keys: ['reconnect:session:s1', 'player:s1'],
                argv: [],
            },
            {
                name: 'orphan cleaned',
                seed: async (r) => {
                    await r.set('reconnect:session:s1', 'tok', { EX: 300 });
                    await r.set('reconnect:token:tok', '{}', { EX: 300 });
                },
                keys: ['reconnect:session:s1', 'player:s1'],
                argv: [],
            },
            { name: 'nothing there', keys: ['reconnect:session:s1', 'player:s1'], argv: [] },
        ],
    },
    {
        label: 'atomicSetRoomStatus',
        script: scripts.ATOMIC_SET_ROOM_STATUS_SCRIPT,
        twin: twins.atomicSetRoomStatusTwin,
        cases: [
            {
                name: 'sets status',
                seed: (r) => r.set('room:R', '{"code":"R","status":"waiting","settings":{}}'),
                keys: ['room:R'],
                argv: ['playing', '600'],
            },
            {
                name: 'default ttl',
                seed: (r) => r.set('room:R', '{"code":"R","status":"waiting"}'),
                keys: ['room:R'],
                argv: ['finished'],
            },
            { name: 'corrupt', seed: (r) => r.set('room:R', '{nope'), keys: ['room:R'], argv: ['playing', '600'] },
            { name: 'missing', keys: ['room:R'], argv: ['playing', '600'] },
        ],
    },
    {
        label: 'atomicGenerateReconnectToken',
        script: scripts.ATOMIC_GENERATE_RECONNECT_TOKEN_SCRIPT,
        twin: twins.atomicGenerateReconnectTokenTwin,
        cases: [
            {
                name: 'new token',
                keys: ['reconnect:session:s1', 'reconnect:token:t1'],
                argv: ['t1', '{"sessionId":"s1"}', '120'],
            },
            {
                name: 'existing token wins',
                seed: (r) => r.set('reconnect:session:s1', 't0', { EX: 100 }),
                keys: ['reconnect:session:s1', 'reconnect:token:t1'],
                argv: ['t1', '{"sessionId":"s1"}', '120'],
            },
            {
                name: 'default ttl',
                keys: ['reconnect:session:s1', 'reconnect:token:t1'],
                argv: ['t1', '{"sessionId":"s1"}'],
            },
        ],
    },
    {
        label: 'atomicPersistGameState',
        script: scripts.ATOMIC_PERSIST_GAME_STATE_SCRIPT,
        twin: twins.atomicPersistGameStateTwin,
        cases: [
            {
                name: 'persists and marks playing',
                seed: async (r) => {
                    await r.set('room:R', '{"code":"R","status":"waiting"}');
                    await r.sAdd('room:R:players', ['s1', 's2']);
                },
                keys: ['room:R:game', 'room:R', 'room:R:players'],
                argv: ['{"id":"g1","words":[]}', '900'],
            },
            {
                name: 'default ttl',
                seed: (r) => r.set('room:R', '{"code":"R"}'),
                keys: ['room:R:game', 'room:R', 'room:R:players'],
                argv: ['{"id":"g1"}'],
            },
            {
                name: 'no room',
                keys: ['room:R:game', 'room:R', 'room:R:players'],
                argv: ['{"id":"g1"}', '900'],
            },
            {
                name: 'corrupt room',
                seed: (r) => r.set('room:R', 'garbage{'),
                keys: ['room:R:game', 'room:R', 'room:R:players'],
                argv: ['{"id":"g1"}', '900'],
            },
        ],
    },
    {
        label: 'atomicSaveGameHistory',
        script: scripts.ATOMIC_SAVE_GAME_HISTORY_SCRIPT,
        twin: twins.atomicSaveGameHistoryTwin,
        cases: [
            {
                name: 'first entry',
                keys: ['history:R:g1', 'history:R:index'],
                argv: ['{"id":"g1"}', 'g1', '1000', '600', '3'],
            },
            {
                name: 'trims to max and keeps an existing score',
                seed: (r) =>
                    r.zAdd('history:R:index', [
                        { value: 'a', score: 1 },
                        { value: 'b', score: 2 },
                        { value: 'g1', score: 3 },
                        { value: 'c', score: 4 },
                    ]),
                keys: ['history:R:g1', 'history:R:index'],
                argv: ['{"id":"g1"}', 'g1', '9999', '600', '2'],
            },
            {
                name: 'defaults',
                keys: ['history:R:g1', 'history:R:index'],
                argv: ['{"id":"g1"}', 'g1'],
            },
        ],
    },
    {
        label: 'compareAndSetGame',
        script: scripts.COMPARE_AND_SET_GAME_SCRIPT,
        twin: twins.compareAndSetGameTwin,
        cases: [
            {
                name: 'swaps keeping ttl',
                seed: (r) => r.set('room:R:game', '{"v":1}', { EX: 500 }),
                keys: ['room:R:game'],
                argv: ['{"v":1}', '{"v":2}', '86400'],
            },
            {
                name: 'no ttl uses fallback',
                seed: (r) => r.set('room:R:game', '{"v":1}'),
                keys: ['room:R:game'],
                argv: ['{"v":1}', '{"v":2}', '700'],
            },
            {
                name: 'mismatch',
                seed: (r) => r.set('room:R:game', '{"v":3}', { EX: 500 }),
                keys: ['room:R:game'],
                argv: ['{"v":1}', '{"v":2}'],
            },
            { name: 'missing', keys: ['room:R:game'], argv: ['{"v":1}', '{"v":2}'] },
        ],
    },
    {
        label: 'atomicRemovePlayer',
        script: scripts.ATOMIC_REMOVE_PLAYER_SCRIPT,
        twin: twins.atomicRemovePlayerTwin,
        cases: [
            {
                name: 'removes from room and team',
                seed: async (r) => {
                    await r.set('player:s1', player(), { EX: 600 });
                    await r.sAdd('room:ROOM1:players', ['s1', 's2']);
                    await r.sAdd('room:ROOM1:team:red', ['s1', 's3']);
                },
                keys: ['player:s1'],
                argv: ['s1'],
            },
            {
                name: 'teamless player',
                seed: async (r) => {
                    await r.set('player:s1', player({ team: null }));
                    await r.sAdd('room:ROOM1:players', ['s1', 's2']);
                },
                keys: ['player:s1'],
                argv: ['s1'],
            },
            {
                name: 'empty room code still SREMs (Lua truthiness)',
                seed: async (r) => {
                    await r.set('player:s1', player({ roomCode: '', team: 'blue' }));
                    await r.sAdd('room::players', ['s1', 's2']);
                    await r.sAdd('room::team:blue', ['s1', 's2']);
                },
                keys: ['player:s1'],
                argv: ['s1'],
            },
            {
                name: 'no room code',
                seed: (r) => r.set('player:s1', JSON.stringify({ sessionId: 's1' })),
                keys: ['player:s1'],
                argv: ['s1'],
            },
            { name: 'corrupt', seed: (r) => r.set('player:s1', '{bad'), keys: ['player:s1'], argv: ['s1'] },
            { name: 'missing', keys: ['player:s1'], argv: ['s1'] },
        ],
    },
    {
        label: 'atomicValidateReconnectToken',
        script: scripts.ATOMIC_VALIDATE_RECONNECT_TOKEN_SCRIPT,
        twin: twins.atomicValidateReconnectTokenTwin,
        cases: [
            {
                name: 'valid token is consumed',
                seed: async (r) => {
                    await r.set('reconnect:token:t', '{"sessionId":"s1","roomCode":"R"}', { EX: 300 });
                    await r.set('reconnect:session:s1', 't', { EX: 300 });
                },
                keys: ['reconnect:token:t', 'reconnect:session:s1'],
                argv: ['s1'],
            },
            {
                name: 'session mismatch',
                seed: (r) => r.set('reconnect:token:t', '{"sessionId":"s2"}', { EX: 300 }),
                keys: ['reconnect:token:t', 'reconnect:session:s1'],
                argv: ['s1'],
            },
            {
                name: 'corrupt',
                seed: (r) => r.set('reconnect:token:t', 'x{', { EX: 300 }),
                keys: ['reconnect:token:t', 'reconnect:session:s1'],
                argv: ['s1'],
            },
            { name: 'missing', keys: ['reconnect:token:t', 'reconnect:session:s1'], argv: ['s1'] },
        ],
    },
    {
        label: 'atomicSetSocketMapping',
        script: scripts.ATOMIC_SET_SOCKET_MAPPING_SCRIPT,
        twin: twins.atomicSetSocketMappingTwin,
        cases: [
            {
                name: 'maps socket and stamps the player',
                seed: (r) => r.set('player:s1', player({ lastIP: '1.1.1.1' }), { EX: 50 }),
                keys: ['player:s1', 'player:s1:socket'],
                argv: ['sock1', '120', '900', '2.2.2.2', '1700000000000'],
            },
            {
                name: 'empty ip leaves the player alone',
                seed: (r) => r.set('player:s1', player(), { EX: 50 }),
                keys: ['player:s1', 'player:s1:socket'],
                argv: ['sock1', '120', '900', '', '1700000000000'],
            },
            {
                name: 'bad now drops lastSeen; defaults',
                seed: (r) => r.set('player:s1', player({ lastSeen: 5 })),
                keys: ['player:s1', 'player:s1:socket'],
                argv: ['sock1', '', '', '3.3.3.3', 'later'],
            },
            {
                name: 'corrupt player',
                seed: (r) => r.set('player:s1', '{x'),
                keys: ['player:s1', 'player:s1:socket'],
                argv: ['sock1', '120', '900', '2.2.2.2', '1'],
            },
            {
                name: 'missing player',
                keys: ['player:s1', 'player:s1:socket'],
                argv: ['sock1', '120', '900', 'ip', '1'],
            },
        ],
    },
];

const schedule: TwinSeed = (r) =>
    r.zAdd('scheduled:player:cleanup', [
        { value: 'a', score: 10 },
        { value: 'b', score: 20 },
        { value: 'c', score: 30 },
        { value: 'd', score: 40 },
    ]);
const SCHED = ['scheduled:player:cleanup'];

const inlineSuites: TwinSuite[] = [
    {
        label: 'dequeueCleanups',
        script: DEQUEUE_CLEANUPS_SCRIPT,
        twin: inlineTwins.dequeueCleanupsTwin,
        cases: [
            { name: 'dequeues due entries up to the limit', seed: schedule, keys: SCHED, argv: ['35', '2'] },
            { name: 'all due', seed: schedule, keys: SCHED, argv: ['100', '50'] },
            { name: 'nothing due', seed: schedule, keys: SCHED, argv: ['5', '50'] },
            { name: 'empty schedule', keys: SCHED, argv: ['100', '50'] },
        ],
    },
    {
        label: 'trimCleanups',
        script: TRIM_CLEANUPS_SCRIPT,
        twin: inlineTwins.trimCleanupsTwin,
        cases: [
            { name: 'trims old entries', seed: schedule, keys: SCHED, argv: ['20'] },
            { name: 'empty schedule', keys: SCHED, argv: ['20'] },
        ],
    },
];

describe('short-script twins match the Lua scripts on real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    describeTwinCases(getRedis, [...suites, ...inlineSuites]);

    it('has a suite for every twin in the module', () => {
        const labels = [...suites, ...inlineSuites].map((s) => s.label + 'Twin').sort();
        expect(labels).toEqual([...Object.keys(twins), ...Object.keys(inlineTwins)].sort());
    });
});
