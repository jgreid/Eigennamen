/**
 * EmulatedRedisClient behaviour that the parity suites don't reach: WATCH/MULTI
 * conflict detection (node-redis v5 throws WatchError), SCAN paging, argument
 * shapes (array or variadic members), ZADD NX, and an unknown script.
 */
import { EmulatedRedisClient, WatchError } from '../../redisEmulator/client';
import { RELEASE_LOCK_SCRIPT } from '../../scripts';
import { isWatchError } from '../../utils/isWatchError';

describe('EmulatedRedisClient', () => {
    it('commits a MULTI when the watched key is unchanged', async () => {
        const c = new EmulatedRedisClient();
        await c.set('k', 'v1');
        await c.watch('k');
        const out = await c.multi().set('k', 'v2', { EX: 60 }).expire('k', 30).exec();
        expect(out).toEqual(['OK', 1]);
        expect(await c.get('k')).toBe('v2');
        expect(await c.ttl('k')).toBe(30);
    });

    it('throws a WatchError, applying nothing, when a watched key changed', async () => {
        const c = new EmulatedRedisClient();
        await c.set('k', 'v1');
        await c.watch('k');
        await c.set('k', 'other');
        const err = await c
            .multi()
            .set('k', 'v2')
            .exec()
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(WatchError);
        expect(isWatchError(err)).toBe(true);
        expect(await c.get('k')).toBe('other');
        // The watch is cleared by exec, so a retry goes through.
        await c.watch('k');
        await expect(c.multi().set('k', 'v3').exec()).resolves.toEqual(['OK']);
    });

    it('treats a TTL change and a delete as modifications; unwatch forgets keys', async () => {
        const c = new EmulatedRedisClient();
        await c.set('k', 'v');
        await c.watch('k');
        await c.expire('k', 10);
        await expect(c.multi().set('k', 'x').exec()).rejects.toBeInstanceOf(WatchError);
        await c.watch('k');
        await c.del('k');
        await expect(c.multi().set('k', 'x').exec()).rejects.toBeInstanceOf(WatchError);
        await c.watch('k');
        await c.unwatch();
        await c.set('k', 'changed');
        await expect(c.multi().set('k', 'x').exec()).resolves.toEqual(['OK']);
    });

    it('runs zAdd NX and zRemRangeByRank inside MULTI', async () => {
        const c = new EmulatedRedisClient();
        await c.zAdd('z', { score: 5, value: 'a' });
        const out = await c
            .multi()
            .zAdd('z', { score: 1, value: 'a' }, { NX: true })
            .zAdd('z', { score: 2, value: 'b' }, { NX: true })
            .zRemRangeByRank('z', 0, -3)
            .exec();
        expect(out).toEqual([0, 1, 0]);
        expect(await c.zRangeWithScores('z', 0, -1)).toEqual([
            { value: 'b', score: 2 },
            { value: 'a', score: 5 },
        ]);
    });

    it('accepts set members variadic or as an array, and del with a list', async () => {
        const c = new EmulatedRedisClient();
        expect(await c.sAdd('s', 'a', 'b')).toBe(2);
        expect(await c.sAdd('s', ['b', 'c'] as unknown as string)).toBe(1);
        expect(await c.sRem('s', ['a', 'c'] as unknown as string)).toBe(2);
        expect(await c.sMembers('s')).toEqual(['b']);
        expect(await c.sIsMember('s', 'b')).toBe(true);
        await c.set('x', '1');
        expect(await c.del(['x', 's', 'missing'])).toBe(2);
        expect(await c.del([])).toBe(0);
    });

    it('pages SCAN with a string cursor and yields batches from scanIterator', async () => {
        const c = new EmulatedRedisClient();
        for (let i = 0; i < 7; i++) await c.set(`timer:r${i}`, '{}');
        await c.set('other', '1');
        const first = await c.scan('0', { MATCH: 'timer:*', COUNT: 3 });
        expect(first.keys).toHaveLength(3);
        expect(first.cursor).not.toBe('0');
        const pages: string[][] = [];
        for await (const page of c.scanIterator({ MATCH: 'timer:*', COUNT: 3 })) pages.push(page);
        expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
        expect(pages.flat().sort()).toEqual([...Array(7).keys()].map((i) => `timer:r${i}`));
    });

    it('dispatches eval by script text and rejects an unknown script', async () => {
        const c = new EmulatedRedisClient();
        await c.set('lock', 'me');
        await expect(c.eval(RELEASE_LOCK_SCRIPT, { keys: ['lock'], arguments: ['me'] })).resolves.toBe(1);
        await expect(c.eval('return 1', { keys: [], arguments: [] })).rejects.toThrow(/NOSCRIPT/);
    });

    it('rejects (does not throw synchronously) on a wrong-type command', async () => {
        const c = new EmulatedRedisClient();
        await c.set('k', 'v');
        const p = c.sAdd('k', 'a');
        await expect(p).rejects.toThrow(/WRONGTYPE/);
    });

    it('calls onCommand after every command and MULTI exec, even a failing one', async () => {
        const c = new EmulatedRedisClient();
        let calls = 0;
        c.onCommand = () => calls++;
        await c.set('k', 'v');
        await c.get('k');
        await c.sAdd('k', 'x').catch(() => undefined);
        await c.multi().set('k', 'w').exec();
        expect(calls).toBe(4);
    });
});

describe('EmulatedRedisClient as the health checks see it', () => {
    afterEach(() => {
        require('../../config/redis').useRedisClient(null);
    });

    it('reports healthy and a memory figure once injected', async () => {
        const redis = require('../../config/redis');
        expect(await redis.isRedisHealthy()).toBe(false); // nothing connected yet

        const c = new EmulatedRedisClient();
        await c.set('room:abc', 'x'.repeat(2048));
        redis.useRedisClient(c);

        expect(await redis.isRedisHealthy()).toBe(true);
        const mem = await redis.getRedisMemoryInfo();
        expect(mem.used_memory).toBeGreaterThan(2048);
        expect(mem.used_memory_human).toMatch(/K$/);
        expect(mem.alert).toBeNull();
        expect(await c.info('server')).toBe('');
    });
});
