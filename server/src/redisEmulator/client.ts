/**
 * An async facade over MemoryRedisStore with the node-redis v5 surface the
 * services use (types/redis.ts `RedisClient`), so the unchanged server code can
 * run inside the GameServer Durable Object. `eval` runs the script's TypeScript
 * twin; every call is synchronous underneath, so each script is atomic just as
 * on Redis.
 *
 * WATCH/MULTI: the DO interleaves async handlers at their awaits, so optimistic
 * locking still matters. `watch` remembers each key's serialized state and
 * `exec` throws a WatchError (as node-redis v5 does) if any changed. That
 * compares values, so a write that restores the exact old value and TTL goes
 * unnoticed, unlike Redis; the one caller (playerService.updatePlayer) only
 * needs "unchanged since read".
 */
import type { RedisClient, RedisMulti } from '../types/redis';

import { MemoryRedisStore } from './store';
import { twinForScript } from './twins/registry';

/** Matched by name in utils/isWatchError.ts, like node-redis's own WatchError. */
export class WatchError extends Error {
    constructor() {
        super('One (or more) of the watched keys has been changed');
        this.name = 'WatchError';
    }
}

type Members = Array<string | string[]>;
const flat = (members: Members): string[] => members.flat();

class EmulatedMulti implements RedisMulti {
    private readonly ops: Array<() => unknown> = [];

    constructor(private readonly client: EmulatedRedisClient) {}

    set(key: string, value: string, options?: { EX?: number }): RedisMulti {
        this.ops.push(() => this.client.store.set(key, value, options ?? {}));
        return this;
    }

    zAdd(key: string, member: { score: number; value: string }, options?: { NX?: boolean }): RedisMulti {
        this.ops.push(() => this.client.zAddSync(key, member, options));
        return this;
    }

    zRemRangeByRank(key: string, start: number, stop: number): RedisMulti {
        this.ops.push(() => this.client.store.zremrangebyrank(key, start, stop));
        return this;
    }

    expire(key: string, seconds: number): RedisMulti {
        this.ops.push(() => this.client.store.expire(key, seconds));
        return this;
    }

    exec(): Promise<unknown[] | null> {
        return this.client.run(() => {
            try {
                if (this.client.watchIsDirty()) throw new WatchError();
                return this.ops.map((op) => op());
            } finally {
                this.client.clearWatch();
            }
        });
    }
}

export class EmulatedRedisClient implements RedisClient {
    private watched = new Map<string, string>();

    /**
     * Called after every command and MULTI exec. The Durable Object sets it to
     * flushStore(), which issues storage writes for whatever just changed, at
     * once: Cloudflare's output gate then holds every message sent after that
     * point until those writes are durable, so no client ever sees a move that
     * could still be lost.
     */
    onCommand: (() => void) | null = null;

    constructor(readonly store: MemoryRedisStore = new MemoryRedisStore()) {}

    /** In-process: always connected (health checks read it). */
    readonly isOpen = true;

    ping(): Promise<string> {
        return Promise.resolve('PONG');
    }

    /**
     * INFO memory, for the health and admin routes: the keyspace's serialised
     * size stands in for used_memory, with no maxmemory (Durable Object storage
     * is the limit, not RAM).
     */
    info(section?: string): Promise<string> {
        const bytes = JSON.stringify(this.store.snapshot()).length;
        const human = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)}M` : `${(bytes / 1024).toFixed(2)}K`;
        const lines = [
            '# Memory',
            `used_memory:${bytes}`,
            `used_memory_human:${human}`,
            `used_memory_peak:${bytes}`,
            `used_memory_peak_human:${human}`,
            'maxmemory:0',
            'maxmemory_human:0B',
        ];
        return Promise.resolve(section && section !== 'memory' ? '' : lines.join('\r\n'));
    }

    /** Wrap a synchronous store call: results resolve, thrown errors reject. */
    run<T>(fn: () => T): Promise<T> {
        try {
            return Promise.resolve(fn());
        } catch (err) {
            return Promise.reject(err);
        } finally {
            this.onCommand?.();
        }
    }

    private fingerprint(key: string): string {
        const type = this.store.type(key);
        let value: unknown = null;
        if (type === 'string') value = this.store.get(key);
        else if (type === 'set') value = this.store.smembers(key).sort();
        else if (type === 'zset') value = this.store.zrangeWithScores(key, 0, -1);
        else if (type === 'list') value = this.store.lrange(key, 0, -1);
        return JSON.stringify([type, value, this.store.pttl(key) < 0 ? this.store.pttl(key) : 'ttl']);
    }

    watchIsDirty(): boolean {
        for (const [key, print] of this.watched) if (this.fingerprint(key) !== print) return true;
        return false;
    }

    clearWatch(): void {
        this.watched.clear();
    }

    zAddSync(key: string, member: { score: number; value: string }, options?: { NX?: boolean }): number {
        if (options?.NX && this.store.zrangeWithScores(key, 0, -1).some((m) => m.value === member.value)) return 0;
        return this.store.zadd(key, [member]);
    }

    // ── strings ──
    get(key: string): Promise<string | null> {
        return this.run(() => this.store.get(key));
    }
    set(key: string, value: string, options?: { EX?: number; PX?: number; NX?: boolean }): Promise<string | null> {
        return this.run(() => this.store.set(key, value, options ?? {}));
    }
    mGet(keys: string[]): Promise<(string | null)[]> {
        return this.run(() => this.store.mget(keys));
    }

    // ── keys ──
    del(key: string | string[]): Promise<number> {
        const keys = Array.isArray(key) ? key : [key];
        return this.run(() => (keys.length ? this.store.del(...keys) : 0));
    }
    exists(key: string): Promise<number> {
        return this.run(() => this.store.exists(key));
    }
    expire(key: string, seconds: number): Promise<number> {
        return this.run(() => this.store.expire(key, seconds));
    }
    ttl(key: string): Promise<number> {
        return this.run(() => this.store.ttl(key));
    }

    // ── sets ──
    sAdd(key: string, ...members: Members): Promise<number> {
        return this.run(() => this.store.sadd(key, ...flat(members)));
    }
    sRem(key: string, ...members: Members): Promise<number> {
        return this.run(() => this.store.srem(key, ...flat(members)));
    }
    sMembers(key: string): Promise<string[]> {
        return this.run(() => this.store.smembers(key));
    }
    sCard(key: string): Promise<number> {
        return this.run(() => this.store.scard(key));
    }
    sIsMember(key: string, value: string): Promise<boolean> {
        return this.run(() => this.store.sismember(key, value) === 1);
    }

    // ── sorted sets ──
    zAdd(key: string, member: { score: number; value: string }, options?: { NX?: boolean }): Promise<number> {
        return this.run(() => this.zAddSync(key, member, options));
    }
    zRem(key: string, member: string | string[]): Promise<number> {
        const members = Array.isArray(member) ? member : [member];
        return this.run(() => (members.length ? this.store.zrem(key, ...members) : 0));
    }
    zRange(key: string, start: number, stop: number, options?: { REV?: boolean }): Promise<string[]> {
        return this.run(() => this.store.zrange(key, start, stop, options?.REV ?? false));
    }
    zRangeWithScores(key: string, start: number, stop: number): Promise<Array<{ value: string; score: number }>> {
        return this.run(() => this.store.zrangeWithScores(key, start, stop));
    }
    zRangeByScore(
        key: string,
        min: number,
        max: number,
        options?: { LIMIT?: { offset: number; count: number } }
    ): Promise<string[]> {
        return this.run(() =>
            this.store.zrangebyscore(key, min, max, options?.LIMIT?.offset ?? 0, options?.LIMIT?.count ?? -1)
        );
    }
    zRemRangeByRank(key: string, start: number, stop: number): Promise<number> {
        return this.run(() => this.store.zremrangebyrank(key, start, stop));
    }
    zCard(key: string): Promise<number> {
        return this.run(() => this.store.zcard(key));
    }

    // ── lists ──
    lPush(key: string, value: string): Promise<number> {
        return this.run(() => this.store.lpush(key, value));
    }
    lTrim(key: string, start: number, stop: number): Promise<string> {
        return this.run(() => this.store.ltrim(key, start, stop));
    }
    lRange(key: string, start: number, stop: number): Promise<string[]> {
        return this.run(() => this.store.lrange(key, start, stop));
    }
    lLen(key: string): Promise<number> {
        return this.run(() => this.store.llen(key));
    }

    // ── transactions ──
    watch(key: string): Promise<string> {
        return this.run(() => {
            this.watched.set(key, this.fingerprint(key));
            return 'OK';
        });
    }
    unwatch(): Promise<string> {
        return this.run(() => {
            this.clearWatch();
            return 'OK';
        });
    }
    multi(): RedisMulti {
        return new EmulatedMulti(this);
    }

    // ── scripting ──
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> {
        return this.run(() => {
            const twin = twinForScript(script);
            if (!twin) throw new Error('NOSCRIPT emulator has no twin for this script');
            return twin(this.store, options.keys, options.arguments);
        });
    }

    // ── scan ──
    private scanPage(cursor: string, match: string, count: number): { cursor: string; keys: string[] } {
        const all = this.store.keys(match).sort();
        const start = Number(cursor) || 0;
        const end = start + Math.max(1, count);
        return { cursor: end >= all.length ? '0' : String(end), keys: all.slice(start, end) };
    }
    scan(cursor: string, options: { MATCH: string; COUNT: number }): Promise<{ cursor: string; keys: string[] }> {
        return this.run(() => this.scanPage(cursor, options.MATCH, options.COUNT));
    }
    /** Batches of keys per iteration, like node-redis v5 (a key set mid-scan may be missed or repeated, as on Redis). */
    async *scanIterator(options: { MATCH: string; COUNT?: number }): AsyncIterable<string[]> {
        let cursor = '0';
        do {
            const page = this.scanPage(cursor, options.MATCH, options.COUNT ?? 10);
            cursor = page.cursor;
            if (page.keys.length) yield page.keys;
        } while (cursor !== '0');
    }
}
