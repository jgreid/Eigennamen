/**
 * The GameServer object's wake-up planning: the alarm must fire for the next
 * turn-timer deadline (so a turn ends on time after an idle object was evicted)
 * and for key expiry, without sweeping a busy keyspace constantly.
 */
import { describe, expect, it } from 'vitest';

import { MemoryRedisStore } from '../../server/src/redisEmulator/store';
import { PAST_DUE_RECHECK_MS, forNodeServer, nextTimerDeadline, nextWake } from '../src/gameServer';
// @ts-expect-error plain ESM helper, no type declarations
import { defineDirname } from '../bundleHelpers.mjs';

const NOW = 1_000_000;
const timer = (endTime: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ roomCode: 'r', endTime, duration: 60, ...extra });

describe('nextTimerDeadline', () => {
    it('is null with no timers', () => {
        expect(nextTimerDeadline(new MemoryRedisStore())).toBeNull();
    });

    it('picks the earliest running timer and skips paused and broken ones', () => {
        const store = new MemoryRedisStore();
        store.set('timer:a', timer(NOW + 50_000));
        store.set('timer:b', timer(NOW + 20_000));
        store.set('timer:c', timer(NOW + 5_000, { paused: true }));
        store.set('timer:d', 'not json');
        store.sadd('timer:e', 'wrong type');
        store.set('room:x', timer(NOW + 1)); // not a timer key
        expect(nextTimerDeadline(store)).toBe(NOW + 20_000);
    });
});

describe('nextWake', () => {
    it('is null for an empty keyspace', () => {
        expect(nextWake(new MemoryRedisStore(), NOW)).toBeNull();
    });

    it('sweeps expiries no sooner than a minute out', () => {
        const store = new MemoryRedisStore();
        store.set('room:x', '1');
        store.pexpire('room:x', 5_000);
        const wake = nextWake(store, Date.now());
        expect(wake).not.toBeNull();
        expect(wake! - Date.now()).toBeGreaterThanOrEqual(59_000);
    });

    it('wakes for a turn timer that ends before the next sweep', () => {
        const store = new MemoryRedisStore();
        const now = Date.now();
        store.set('room:x', '1');
        store.pexpire('room:x', 5_000);
        store.set('timer:x', timer(now + 30_000));
        expect(nextWake(store, now)).toBe(now + 30_000);
    });

    it('wakes for a timer even when no key has a TTL', () => {
        const store = new MemoryRedisStore();
        store.set('timer:x', timer(NOW + 90_000));
        expect(nextWake(store, NOW)).toBe(NOW + 90_000);
    });

    it('checks back later on a past-due timer instead of re-firing the alarm at once', () => {
        // An alarm set in the past fires immediately; a timer key that outlived its
        // deadline (its expiry callback failed) would spin the alarm in a loop.
        const store = new MemoryRedisStore(() => NOW);
        store.set('timer:x', timer(NOW - 1_000));
        expect(nextWake(store, NOW)).toBe(NOW + PAST_DUE_RECHECK_MS);
        store.set('timer:x', timer(NOW));
        expect(nextWake(store, NOW)).toBe(NOW + PAST_DUE_RECHECK_MS);
    });
});

describe('defineDirname (Worker bundle)', () => {
    it('gives modules that use __dirname their /bundle directory', () => {
        const file = new URL('../../server/src/routes/adminRoutes.ts', import.meta.url).pathname;
        const out = defineDirname("const p = path.join(__dirname, 'x');\n", file) as string;
        expect(out.startsWith('const __dirname = "/bundle/server/src/routes";\n')).toBe(true);
    });

    it('leaves other modules alone', () => {
        expect(defineDirname('export const a = 1;\n', '/x/server/src/a.ts')).toBe('export const a = 1;\n');
    });
});

describe('forNodeServer', () => {
    it('drops Accept-Encoding so Express never compresses', () => {
        const req = new Request('https://e.example/admin', {
            headers: { 'Accept-Encoding': 'gzip, br', Authorization: 'Basic x' },
        });
        const out = forNodeServer(req);
        expect(out.headers.get('Accept-Encoding')).toBeNull();
        expect(out.headers.get('Authorization')).toBe('Basic x');
        expect(out.url).toBe(req.url);
    });

    it('passes a request without it through unchanged', () => {
        const req = new Request('https://e.example/api/rooms');
        expect(forNodeServer(req)).toBe(req);
    });
});
