/**
 * The Durable Object's in-memory Redis (redisEmulator/store.ts) against real
 * Redis: the same seeded random command stream goes to both, and every reply
 * and the final keyspace must match. Covers the commands the server and its
 * Lua scripts use, including type errors, NX/XX, TTL codes, empty-collection
 * deletion and sorted-set rank order with tied scores.
 */
process.env['REDIS_URL'] = 'memory';

import type { RedisClientType } from 'redis';

import { connectRedis, disconnectRedis, getRedis as getAppRedis } from '../../config/redis';
import { MemoryRedisStore, WrongTypeError } from '../../redisEmulator/store';
import { hashString, seededRandom } from '../../services/game/boardGenerator';

/** The full node-redis API (the app's RedisClient type narrows it to what services use). */
const getRedis = (): RedisClientType => getAppRedis() as unknown as RedisClientType;

const CONNECT_TIMEOUT_MS = 20000;
const PREFIX = 'emu:';
const KEYS = ['a', 'b', 'c', 'd', 'e'].map((k) => PREFIX + k);
const MEMBERS = ['m1', 'm2', 'm3', 'm4'];

type Cmd = { name: string; real: () => Promise<unknown>; emu: () => unknown };

function makeRng(seed: string): () => number {
    let s = hashString(seed);
    return () => seededRandom(s++);
}

/** Run one side, mapping a type error to a comparable marker. */
async function settle(fn: () => unknown): Promise<unknown> {
    try {
        return await fn();
    } catch (err) {
        const msg = err instanceof WrongTypeError ? err.message : String((err as Error).message ?? err);
        return msg.startsWith('WRONGTYPE') ? 'WRONGTYPE' : `ERR:${msg}`;
    }
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
    return arr[Math.floor(rng() * arr.length)] as T;
}

function nextCmd(rng: () => number, store: MemoryRedisStore): Cmd {
    const r = getRedis();
    const key = pick(rng, KEYS);
    const member = pick(rng, MEMBERS);
    const n = Math.floor(rng() * 6) - 2; // -2..3
    const choice = Math.floor(rng() * 22);
    switch (choice) {
        case 0: {
            const v = `v${Math.floor(rng() * 100)}`;
            const opts = pick(rng, [{}, { EX: 600 }, { NX: true }, { XX: true }, { NX: true, EX: 300 }] as const);
            return {
                name: `set ${key} ${JSON.stringify(opts)}`,
                real: () => r.set(key, v, opts),
                emu: () => store.set(key, v, opts),
            };
        }
        case 1:
            return { name: `get ${key}`, real: () => r.get(key), emu: () => store.get(key) };
        case 2:
            return { name: `del ${key}`, real: () => r.del(key), emu: () => store.del(key) };
        case 3:
            return { name: `exists ${key}`, real: () => r.exists(key), emu: () => store.exists(key) };
        case 4:
            return { name: `expire ${key}`, real: () => r.expire(key, 900), emu: () => store.expire(key, 900) };
        case 5:
            return { name: `ttl ${key}`, real: () => r.ttl(key), emu: () => store.ttl(key) };
        case 6:
            return { name: `incr ${key}`, real: () => r.incr(key), emu: () => store.incr(key) };
        case 7:
            return {
                name: `sadd ${key} ${member}`,
                real: () => r.sAdd(key, member),
                emu: () => store.sadd(key, member),
            };
        case 8:
            return {
                name: `srem ${key} ${member}`,
                real: () => r.sRem(key, member),
                emu: () => store.srem(key, member),
            };
        case 9:
            return {
                name: `smembers ${key}`,
                real: async () => (await r.sMembers(key)).sort(),
                emu: () => store.smembers(key).sort(),
            };
        case 10:
            return {
                name: `sismember ${key} ${member}`,
                real: async () => Number(await r.sIsMember(key, member)),
                emu: () => store.sismember(key, member),
            };
        case 11:
            return { name: `scard ${key}`, real: () => r.sCard(key), emu: () => store.scard(key) };
        case 12: {
            // Tied scores are common so the member tiebreak is exercised.
            const score = Math.floor(rng() * 3);
            return {
                name: `zadd ${key} ${score} ${member}`,
                real: () => r.zAdd(key, { score, value: member }),
                emu: () => store.zadd(key, [{ score, value: member }]),
            };
        }
        case 13:
            return {
                name: `zrem ${key} ${member}`,
                real: () => r.zRem(key, member),
                emu: () => store.zrem(key, member),
            };
        case 14:
            return {
                name: `zrange ${key} 0 ${n}`,
                real: () => r.zRange(key, 0, n),
                emu: () => store.zrange(key, 0, n),
            };
        case 15:
            return {
                name: `zrange REV ${key} 0 ${n}`,
                real: () => r.zRange(key, 0, n, { REV: true }),
                emu: () => store.zrange(key, 0, n, true),
            };
        case 16:
            return {
                name: `zrangeWithScores ${key} ${n} -1`,
                real: () => r.zRangeWithScores(key, n, -1),
                emu: () => store.zrangeWithScores(key, n, -1),
            };
        case 17:
            return { name: `zcard ${key}`, real: () => r.zCard(key), emu: () => store.zcard(key) };
        case 18:
            return {
                name: `lpush ${key} ${member}`,
                real: () => r.lPush(key, member),
                emu: () => store.lpush(key, member),
            };
        case 19:
            return {
                name: `lrange ${key} 0 ${n}`,
                real: () => r.lRange(key, 0, n),
                emu: () => store.lrange(key, 0, n),
            };
        case 20:
            return { name: `ltrim ${key} 0 1`, real: () => r.lTrim(key, 0, 1), emu: () => store.ltrim(key, 0, 1) };
        default:
            return { name: `mget`, real: () => r.mGet(KEYS), emu: () => store.mget(KEYS) };
    }
}

describe('MemoryRedisStore matches real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    for (const seed of ['one', 'two', 'three', 'four']) {
        it(`replies identically to a random command stream (seed ${seed})`, async () => {
            const r = getRedis();
            await r.del(KEYS);
            const store = new MemoryRedisStore();
            const rng = makeRng(seed);
            for (let i = 0; i < 400; i++) {
                const cmd = nextCmd(rng, store);

                const real = await settle(cmd.real);

                const emu = await settle(cmd.emu);
                expect({ step: i, cmd: cmd.name, reply: emu }).toEqual({ step: i, cmd: cmd.name, reply: real });
            }
            const realKeys = (await r.keys(`${PREFIX}*`)).sort();
            expect(store.keys(`${PREFIX}*`).sort()).toEqual(realKeys);
            for (const key of realKeys) {
                expect({ key, type: store.type(key) }).toEqual({ key, type: await r.type(key) });
            }
        }, 30000);
    }

    it('survives a snapshot round trip and expires keys on its clock', () => {
        let now = 1_000_000;
        const store = new MemoryRedisStore(() => now);
        store.set('s', 'x', { EX: 10 });
        store.sadd('set', 'a', 'b');
        store.zadd('z', [
            { value: 'p', score: 2 },
            { value: 'q', score: 1 },
        ]);
        store.lpush('l', '1', '2');
        const copy = new MemoryRedisStore(() => now);
        copy.restore(JSON.parse(JSON.stringify(store.snapshot())));
        expect(copy.get('s')).toBe('x');
        expect(copy.smembers('set').sort()).toEqual(['a', 'b']);
        expect(copy.zrange('z', 0, -1)).toEqual(['q', 'p']);
        expect(copy.lrange('l', 0, -1)).toEqual(['2', '1']);
        expect(copy.nextExpiry()).toBe(now + 10_000);
        now += 10_000;
        expect(copy.ttl('s')).toBe(-2);
        expect(copy.get('s')).toBeNull();
        expect(copy.purgeExpired()).toBe(0);
    });

    it('matches SCAN-style glob matching', () => {
        const store = new MemoryRedisStore();
        for (const k of ['timer:AB', 'timer:CD', 'room:AB', 'reconnect:session:1']) store.set(k, '1');
        expect(store.keys('timer:*').sort()).toEqual(['timer:AB', 'timer:CD']);
        expect(store.keys('reconnect:session:*')).toEqual(['reconnect:session:1']);
        expect(store.keys('room:?B')).toEqual(['room:AB']);
    });
});
