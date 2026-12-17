/**
 * The timer twins (redisEmulator/twins/timerTwins.ts) and the room TTL refresh
 * against the real Lua scripts, case by case: running, paused, expired, stale
 * expiry (A11 compare-and-delete), corrupt and missing timers, and the TIME /
 * tonumber fallbacks. Same comparison as luaTwinsSmall.test.ts.
 */
process.env['REDIS_URL'] = 'memory';

import type { TwinSeed, TwinSuite } from '../helpers/twinParity';

import { connectRedis, disconnectRedis, getRedis } from '../../config/redis';
import * as scripts from '../../scripts';
import * as twins from '../../redisEmulator/twins/timerTwins';
import { describeTwinCases } from '../helpers/twinParity';

const CONNECT_TIMEOUT_MS = 20000;
const KEY = 'timer:ROOM1';
const NOW = 1_700_000_000_000;

const timer = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ startTime: NOW - 30_000, endTime: NOW + 30_500, duration: 60, instanceId: 'i0', ...extra });
const seedTimer =
    (extra: Record<string, unknown> = {}, ttl = 120): TwinSeed =>
    (r) =>
        r.set(KEY, timer(extra), { EX: ttl });
/** A timer relative to the wall clock, for the TIME-fallback cases (½s away from a ceil boundary). */
const seedLiveTimer =
    (extra: Record<string, unknown> = {}): TwinSeed =>
    (r) =>
        r.set(KEY, JSON.stringify({ startTime: 0, endTime: Date.now() + 20_500, duration: 60, ...extra }), { EX: 120 });
const corrupt: TwinSeed = (r) => r.set(KEY, '{broken', { EX: 120 });
const paused = { paused: true, pausedAt: NOW - 5_000, remainingWhenPaused: 12 };

const suites: TwinSuite[] = [
    {
        label: 'atomicAddTime',
        script: scripts.ATOMIC_ADD_TIME_SCRIPT,
        twin: twins.atomicAddTimeTwin,
        cases: [
            { name: 'adds time', seed: seedTimer(), keys: [KEY], argv: ['30', 'i1', String(NOW), '60'] },
            {
                name: 'negative add floors at zero',
                seed: seedTimer(),
                keys: [KEY],
                argv: ['-90', 'i1', String(NOW), '5'],
            },
            { name: 'defaults and TIME fallback', seed: seedLiveTimer(), keys: [KEY], argv: ['', 'i1'] },
            { name: 'paused', seed: seedTimer(paused), keys: [KEY], argv: ['30', 'i1', String(NOW)] },
            {
                name: 'null paused is truthy in Lua',
                seed: seedTimer({ paused: null }),
                keys: [KEY],
                argv: ['30', 'i1', String(NOW)],
            },
            { name: 'already expired', seed: seedTimer(), keys: [KEY], argv: ['30', 'i1', String(NOW + 40_000)] },
            { name: 'corrupt', seed: corrupt, keys: [KEY], argv: ['30', 'i1', String(NOW)] },
            { name: 'missing', keys: [KEY], argv: ['30', 'i1', String(NOW)] },
        ],
    },
    {
        label: 'atomicTimerStatus',
        script: scripts.ATOMIC_TIMER_STATUS_SCRIPT,
        twin: twins.atomicTimerStatusTwin,
        cases: [
            { name: 'running', seed: seedTimer(), keys: [KEY], argv: [String(NOW)] },
            { name: 'running past end', seed: seedTimer(), keys: [KEY], argv: [String(NOW + 31_000)] },
            { name: 'TIME fallback', seed: seedLiveTimer(), keys: [KEY], argv: [] },
            { name: 'paused', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW)] },
            { name: 'paused too long expires', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW + 8_000)] },
            {
                name: 'paused without pausedAt reads as running',
                seed: seedTimer({ paused: true, remainingWhenPaused: 12 }),
                keys: [KEY],
                argv: [String(NOW)],
            },
            { name: 'corrupt', seed: corrupt, keys: [KEY], argv: [String(NOW)] },
            { name: 'missing', keys: [KEY], argv: [String(NOW)] },
        ],
    },
    {
        label: 'atomicPauseTimer',
        script: scripts.ATOMIC_PAUSE_TIMER_SCRIPT,
        twin: twins.atomicPauseTimerTwin,
        cases: [
            { name: 'pauses', seed: seedTimer(), keys: [KEY], argv: [String(NOW), '3600'] },
            { name: 'defaults and TIME fallback', seed: seedLiveTimer(), keys: [KEY], argv: [], serverClock: true },
            {
                name: 'false paused is not paused',
                seed: seedTimer({ paused: false }),
                keys: [KEY],
                argv: [String(NOW)],
            },
            { name: 'already paused', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW)] },
            { name: 'expired is deleted', seed: seedTimer(), keys: [KEY], argv: [String(NOW + 30_500)] },
            { name: 'corrupt', seed: corrupt, keys: [KEY], argv: [String(NOW)] },
            { name: 'missing', keys: [KEY], argv: [String(NOW)] },
        ],
    },
    {
        label: 'atomicResumeTimer',
        script: scripts.ATOMIC_RESUME_TIMER_SCRIPT,
        twin: twins.atomicResumeTimerTwin,
        cases: [
            { name: 'resumes', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW)] },
            { name: 'paused too long', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW + 7_000)] },
            {
                name: 'no pausedAt skips the expiry check',
                seed: seedTimer({ paused: true, remainingWhenPaused: 3 }),
                keys: [KEY],
                argv: [String(NOW + 999_999)],
            },
            {
                name: 'TIME fallback',
                seed: (r) =>
                    r.set(
                        KEY,
                        JSON.stringify({ endTime: 1, paused: true, pausedAt: Date.now(), remainingWhenPaused: 9 })
                    ),
                keys: [KEY],
                argv: [],
            },
            {
                name: 'invalid remaining',
                seed: seedTimer({ paused: true, pausedAt: NOW, remainingWhenPaused: 0 }),
                keys: [KEY],
                argv: [String(NOW)],
            },
            {
                name: 'missing remaining',
                seed: seedTimer({ paused: true, pausedAt: NOW }),
                keys: [KEY],
                argv: [String(NOW)],
            },
            { name: 'not paused', seed: seedTimer(), keys: [KEY], argv: [String(NOW)] },
            { name: 'corrupt', seed: corrupt, keys: [KEY], argv: [String(NOW)] },
            { name: 'missing', keys: [KEY], argv: [String(NOW)] },
        ],
    },
    {
        label: 'atomicExpireTimer',
        script: scripts.ATOMIC_EXPIRE_TIMER_SCRIPT,
        twin: twins.atomicExpireTimerTwin,
        cases: [
            { name: 'matching endTime expires', seed: seedTimer(), keys: [KEY], argv: [String(NOW + 30_500)] },
            { name: 'stale endTime is superseded', seed: seedTimer(), keys: [KEY], argv: [String(NOW)] },
            { name: 'no expected endTime', seed: seedTimer(), keys: [KEY], argv: [] },
            { name: 'paused', seed: seedTimer(paused), keys: [KEY], argv: [String(NOW + 30_500)] },
            { name: 'corrupt is deleted', seed: corrupt, keys: [KEY], argv: ['1'] },
            { name: 'gone', keys: [KEY], argv: ['1'] },
        ],
    },
    {
        label: 'atomicRefreshTtl',
        script: scripts.ATOMIC_REFRESH_TTL_SCRIPT,
        twin: twins.atomicRefreshTtlTwin,
        cases: [
            {
                name: 'refreshes every room key that exists',
                seed: async (r) => {
                    await r.set('room:R', '{}', { EX: 10 });
                    await r.sAdd('room:R:players', ['s1', 's2', 's3']);
                    await r.set('player:s1', '{}', { EX: 10 });
                    await r.set('player:s2', '{}');
                    await r.set('session:auth:s1', 'x', { EX: 10 });
                    await r.set('room:R:game', '{}', { EX: 10 });
                    await r.sAdd('room:R:team:red', ['s1']);
                    await r.set('unrelated', 'keep', { EX: 10 });
                },
                keys: ['room:R', 'room:R:players', 'room:R:game', 'room:R:team:red', 'room:R:team:blue'],
                argv: ['5000'],
            },
            {
                name: 'default ttl, nothing but the room',
                seed: (r) => r.set('room:R', '{}', { EX: 10 }),
                keys: ['room:R', 'room:R:players', 'room:R:game', 'room:R:team:red', 'room:R:team:blue'],
                argv: [],
            },
        ],
    },
];

describe('timer twins match the Lua scripts on real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    describeTwinCases(getRedis, suites);

    it('has a suite for every twin in the module', () => {
        expect(suites.map((s) => s.label + 'Twin').sort()).toEqual(Object.keys(twins).sort());
    });
});
