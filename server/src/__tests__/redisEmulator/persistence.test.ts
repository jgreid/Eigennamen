/**
 * Write-through persistence (redisEmulator/persistence.ts): a keyspace survives
 * a reload from storage, only changed keys are written, deletes and expiries
 * reach storage, and large flushes respect the 128-key batch limit.
 */
import type { EntryStorage } from '../../redisEmulator/persistence';

import { EmulatedRedisClient } from '../../redisEmulator/client';
import { flushStore, loadStore } from '../../redisEmulator/persistence';
import { ATOMIC_CREATE_ROOM_SCRIPT } from '../../scripts';

class MapStorage implements EntryStorage {
    readonly data = new Map<string, unknown>();
    readonly calls: Array<{ op: 'put' | 'delete'; n: number }> = [];

    list<T>(options: { prefix: string }): Promise<Map<string, T>> {
        const out = new Map<string, T>();
        for (const [k, v] of this.data) if (k.startsWith(options.prefix)) out.set(k, structuredClone(v) as T);
        return Promise.resolve(out);
    }
    put<T>(entries: Record<string, T>): Promise<void> {
        const keys = Object.keys(entries);
        if (keys.length > 128) throw new Error('too many keys');
        this.calls.push({ op: 'put', n: keys.length });
        for (const k of keys) this.data.set(k, structuredClone(entries[k]));
        return Promise.resolve();
    }
    delete(keys: string[]): Promise<number> {
        if (keys.length > 128) throw new Error('too many keys');
        this.calls.push({ op: 'delete', n: keys.length });
        let n = 0;
        for (const k of keys) if (this.data.delete(k)) n++;
        return Promise.resolve(n);
    }
}

describe('emulator persistence', () => {
    it('reloads every type of key with its expiry', async () => {
        let now = 1_000_000;
        const clock = (): number => now;
        const storage = new MapStorage();
        const a = new EmulatedRedisClient(await loadStore(storage, clock));
        await a.set('s', 'v', { EX: 100 });
        await a.sAdd('set', 'x', 'y');
        await a.zAdd('z', { score: 2, value: 'm' });
        await a.lPush('l', 'one');
        await a.lPush('l', 'two');
        await a.eval(ATOMIC_CREATE_ROOM_SCRIPT, {
            keys: ['room:r', 'room:r:players', 'player:h'],
            arguments: ['{"code":"r"}', '600', '{"sessionId":"h"}', '600', 'h'],
        });
        expect(await flushStore(a.store, storage)).toBe(7);

        now += 50_000;
        const b = new EmulatedRedisClient(await loadStore(storage, clock));
        expect(await b.get('s')).toBe('v');
        expect(await b.ttl('s')).toBe(50);
        expect((await b.sMembers('set')).sort()).toEqual(['x', 'y']);
        expect(await b.zRangeWithScores('z', 0, -1)).toEqual([{ value: 'm', score: 2 }]);
        expect(await b.lRange('l', 0, -1)).toEqual(['two', 'one']);
        expect(await b.sMembers('room:r:players')).toEqual(['h']);
        expect(await b.get('player:h')).toBe('{"sessionId":"h"}');
    });

    it('writes only what changed, and deletes what was removed', async () => {
        const storage = new MapStorage();
        const c = new EmulatedRedisClient(await loadStore(storage));
        await c.set('a', '1');
        await c.set('b', '2');
        await c.sAdd('s', 'm');
        await flushStore(c.store, storage);
        storage.calls.length = 0;

        await c.get('a');
        await c.sMembers('s');
        expect(await flushStore(c.store, storage)).toBe(0);
        expect(storage.calls).toEqual([]);

        await c.set('a', '9');
        await c.del('b');
        await c.sRem('s', 'm');
        await c.sRem('s', 'not-there');
        expect(await flushStore(c.store, storage)).toBe(3);
        expect([...storage.data.keys()].sort()).toEqual(['k:a']);
    });

    it('persists lazy and purged expiry as deletes, and drops keys that expired while unloaded', async () => {
        let now = 0;
        const clock = (): number => now;
        const storage = new MapStorage();
        const c = new EmulatedRedisClient(await loadStore(storage, clock));
        await c.set('short', 'x', { EX: 1 });
        await c.set('long', 'y', { EX: 100 });
        await flushStore(c.store, storage);
        now = 5_000;
        expect(await c.get('short')).toBeNull();
        await flushStore(c.store, storage);
        expect(storage.data.has('k:short')).toBe(false);

        now = 200_000;
        const reloaded = await loadStore(storage, clock);
        expect(reloaded.keys()).toEqual([]);
        await flushStore(reloaded, storage);
        expect(storage.data.size).toBe(0);
    });

    it('batches large flushes in 128-key calls', async () => {
        const storage = new MapStorage();
        const c = new EmulatedRedisClient(await loadStore(storage));
        for (let i = 0; i < 300; i++) await c.set(`k${i}`, String(i));
        await flushStore(c.store, storage);
        expect(storage.calls.map((x) => x.n)).toEqual([128, 128, 44]);
        await c.del([...Array(300).keys()].map((i) => `k${i}`));
        storage.calls.length = 0;
        await flushStore(c.store, storage);
        expect(storage.calls.map((x) => x.n)).toEqual([128, 128, 44]);
        expect(storage.data.size).toBe(0);
    });
});
