/**
 * Helpers for Lua-twin parity tests (redisEmulator/twins): mirror a real Redis
 * keyspace into the emulator store, run a script on real Redis and its twin on
 * the store with the same KEYS/ARGV, and compare replies and keyspaces in a
 * canonical form.
 *
 * Canonical form: JSON string values are parsed; null/undefined object fields
 * are dropped and empty arrays/objects are treated alike (cjson encodes an empty
 * Lua table as `{}`, and Lua results omit nullable fields, the Upstash contract
 * in CLAUDE.md). TTLs compare as "none" or a whole-second count within 2s.
 */
import type { RedisClientType } from 'redis';

import { MemoryRedisStore } from '../../redisEmulator/store';
import type { LuaTwin } from '../../redisEmulator/twins/types';

/** The app's narrowed RedisClient or node-redis's own client; cast to the full API here. */
type AnyRedis = unknown;

export function canon(value: unknown): unknown {
    if (typeof value === 'string') {
        const t = value.trim();
        if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
            try {
                return canon(JSON.parse(t));
            } catch {
                return value;
            }
        }
        return value;
    }
    if (Array.isArray(value)) return value.length === 0 ? '<empty>' : value.map(canon);
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== null && v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canon(v)] as const);
        return entries.length === 0 ? '<empty>' : Object.fromEntries(entries);
    }
    return value;
}

interface KeyDump {
    type: string;
    value: unknown;
    ttl: number;
}

/** Real keys matching `pattern`, as { key: { type, value, ttl } }. */
export async function dumpReal(redis: AnyRedis, pattern: string): Promise<Record<string, KeyDump>> {
    const r = redis as RedisClientType;
    const out: Record<string, KeyDump> = {};
    for (const key of (await r.keys(pattern)).sort()) {
        const type = await r.type(key);
        let value: unknown;
        if (type === 'string') value = await r.get(key);
        else if (type === 'set') value = (await r.sMembers(key)).sort();
        else if (type === 'zset') value = await r.zRangeWithScores(key, 0, -1);
        else if (type === 'list') value = await r.lRange(key, 0, -1);
        out[key] = { type, value, ttl: await r.ttl(key) };
    }
    return out;
}

export function dumpEmu(store: MemoryRedisStore, pattern: string): Record<string, KeyDump> {
    const out: Record<string, KeyDump> = {};
    for (const key of store.keys(pattern).sort()) {
        const type = store.type(key);
        let value: unknown;
        if (type === 'string') value = store.get(key);
        else if (type === 'set') value = store.smembers(key).sort();
        else if (type === 'zset') value = store.zrangeWithScores(key, 0, -1);
        else if (type === 'list') value = store.lrange(key, 0, -1);
        out[key] = { type, value, ttl: store.ttl(key) };
    }
    return out;
}

/** A fresh store holding a copy of the real keys matching `pattern` (TTLs included). */
export async function mirrorIntoStore(redis: AnyRedis, pattern: string): Promise<MemoryRedisStore> {
    const store = new MemoryRedisStore();
    const dump = await dumpReal(redis, pattern);
    for (const [key, { type, value, ttl }] of Object.entries(dump)) {
        if (type === 'string') store.set(key, value as string);
        else if (type === 'set') store.sadd(key, ...(value as string[]));
        else if (type === 'zset') store.zadd(key, value as Array<{ value: string; score: number }>);
        else if (type === 'list') store.lpush(key, ...[...(value as string[])].reverse());
        if (ttl > 0) store.expire(key, ttl);
    }
    return store;
}

/** Throws a readable diff-friendly object when the two keyspaces differ. */
export function keyspaceCanon(dump: Record<string, KeyDump>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, { type, value, ttl }] of Object.entries(dump)) {
        out[key] = { type, value: canon(value), ttl: ttl < 0 ? ttl : 'set' };
    }
    return out;
}

export function ttlsClose(a: Record<string, KeyDump>, b: Record<string, KeyDump>): string[] {
    const bad: string[] = [];
    for (const key of Object.keys(a)) {
        const x = a[key]?.ttl ?? -2;
        const y = b[key]?.ttl ?? -2;
        if (x > 0 && y > 0 ? Math.abs(x - y) > 2 : x !== y) bad.push(`${key}: ${x} vs ${y}`);
    }
    return bad;
}

/** Run a script on Redis and its twin on the store; replies in canonical form. */
export async function runBoth(
    redis: AnyRedis,
    store: MemoryRedisStore,
    script: string,
    twin: LuaTwin,
    keys: string[],
    argv: string[]
): Promise<{ real: unknown; emu: unknown }> {
    const real = await (redis as RedisClientType).eval(script, { keys, arguments: argv });
    const emu = twin(store, keys, argv);
    return { real: canon(real), emu: canon(emu) };
}

export type TwinSeed = (r: RedisClientType) => Promise<unknown>;
export interface TwinCase {
    name: string;
    seed?: TwinSeed;
    keys: string[];
    argv: string[];
    /** The script reads Redis TIME: real and emulated clocks differ by a few ms, so mask them. */
    serverClock?: boolean;
}
export interface TwinSuite {
    label: string;
    script: string;
    twin: LuaTwin;
    cases: TwinCase[];
}

/** Replace millisecond timestamps within a minute of now with a marker (deep). */
export function maskNow(value: unknown): unknown {
    if (typeof value === 'number') return Math.abs(value - Date.now()) < 60_000 ? '<now>' : value;
    if (Array.isArray(value)) return value.map(maskNow);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskNow(v)]));
    }
    return value;
}

/**
 * One Jest test per case: flush, seed real Redis, mirror into a fresh store,
 * run script and twin, then require the same reply, keyspace and TTLs (±2s).
 * Call inside a describe whose beforeAll connects the app's Redis.
 */
export function describeTwinCases(redis: () => AnyRedis, suites: TwinSuite[]): void {
    for (const { label, script, twin, cases } of suites) {
        describe(label, () => {
            for (const c of cases) {
                it(c.name, async () => {
                    const r = redis() as RedisClientType;
                    await r.flushDb();
                    if (c.seed) await c.seed(r);
                    const store = await mirrorIntoStore(r, '*');
                    const { real, emu } = await runBoth(r, store, script, twin, c.keys, c.argv);
                    const mask = c.serverClock ? maskNow : (v: unknown): unknown => v;
                    expect(mask(emu)).toEqual(mask(real));
                    const realDump = await dumpReal(r, '*');
                    const emuDump = dumpEmu(store, '*');
                    expect(mask(keyspaceCanon(emuDump))).toEqual(mask(keyspaceCanon(realDump)));
                    expect(ttlsClose(realDump, emuDump)).toEqual([]);
                });
            }
        });
    }
}
