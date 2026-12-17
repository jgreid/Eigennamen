/**
 * In-memory Redis keyspace for the Cloudflare GameServer Durable Object
 * (docs/CLOUDFLARE_MIGRATION.md, stage A).
 *
 * The Durable Object handles one event at a time, so this store is synchronous
 * and needs no locking. It implements only the commands the server and its Lua
 * scripts use, with Redis's semantics for them: per-key types (WRONGTYPE on a
 * mismatch), lazy expiry, TTL return codes (-2 missing, -1 no expiry), sorted
 * set ordering by (score, member). `snapshot()`/`restore()` let the Durable
 * Object persist the keyspace to its own storage.
 *
 * The clock is injectable so tests (and parity runs against real Redis) can pin it.
 */

type StringEntry = { type: 'string'; value: string };
type SetEntry = { type: 'set'; value: Set<string> };
type ZSetEntry = { type: 'zset'; value: Map<string, number> };
type ListEntry = { type: 'list'; value: string[] };
type Entry = (StringEntry | SetEntry | ZSetEntry | ListEntry) & { expiresAt: number | null };

export class WrongTypeError extends Error {
    constructor() {
        super('WRONGTYPE Operation against a key holding the wrong kind of value');
        this.name = 'WrongTypeError';
    }
}

export interface SetOptions {
    EX?: number;
    PX?: number;
    NX?: boolean;
    XX?: boolean;
    KEEPTTL?: boolean;
}

export interface ZMember {
    value: string;
    score: number;
}

/** One key in serialisable form (snapshot entries and write-through records). */
export interface StoredEntry {
    t: Entry['type'];
    v: unknown;
    e: number | null;
}

export interface StoreSnapshot {
    v: 1;
    entries: Array<[string, StoredEntry]>;
}

/** Glob match for SCAN MATCH (supports * ? and [...], as Redis does). */
function globToRegExp(pattern: string): RegExp {
    let re = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i] as string;
        if (c === '*') re += '.*';
        else if (c === '?') re += '.';
        else if (c === '[') {
            const end = pattern.indexOf(']', i + 1);
            if (end === -1) re += '\\[';
            else {
                re += `[${pattern.slice(i + 1, end).replace(/\\/g, '\\\\')}]`;
                i = end;
            }
        } else if (c === '\\' && i + 1 < pattern.length) {
            re += `\\${pattern[++i]}`;
        } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
    }
    return new RegExp(`${re}$`, 's');
}

/** Redis-style index normalisation for LRANGE/ZRANGE (negative = from the end). */
function rangeBounds(len: number, start: number, stop: number): [number, number] | null {
    let s = start < 0 ? len + start : start;
    let e = stop < 0 ? len + stop : stop;
    if (s < 0) s = 0;
    if (e >= len) e = len - 1;
    if (s > e || s >= len) return null;
    return [s, e];
}

export class MemoryRedisStore {
    private readonly data = new Map<string, Entry>();
    /** Keys written, deleted or expired since the last takeChanges(). */
    private readonly dirty = new Set<string>();

    constructor(private readonly now: () => number = () => Date.now()) {}

    // ── internals ────────────────────────────────────────────────────────

    private live(key: string): Entry | undefined {
        const entry = this.data.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
            this.data.delete(key);
            this.dirty.add(key);
            return undefined;
        }
        return entry;
    }

    private typed<T extends Entry['type']>(key: string, type: T): Extract<Entry, { type: T }> | undefined {
        const entry = this.live(key);
        if (!entry) return undefined;
        if (entry.type !== type) throw new WrongTypeError();
        return entry as Extract<Entry, { type: T }>;
    }

    /** Drop a collection key once it is empty (Redis never stores empty sets/lists/zsets). */
    private dropIfEmpty(key: string, entry: SetEntry | ZSetEntry | ListEntry): void {
        const size = Array.isArray(entry.value) ? entry.value.length : entry.value.size;
        if (size === 0) this.data.delete(key);
    }

    /** Return the entry for in-place mutation, recording the key as changed. */
    private touch<T extends Entry>(key: string, entry: T): T {
        this.dirty.add(key);
        return entry;
    }

    // ── keys ─────────────────────────────────────────────────────────────

    exists(...keys: string[]): number {
        return keys.reduce((n, k) => n + (this.live(k) ? 1 : 0), 0);
    }

    del(...keys: string[]): number {
        let n = 0;
        for (const k of keys) {
            if (this.live(k)) {
                this.data.delete(k);
                this.dirty.add(k);
                n++;
            }
        }
        return n;
    }

    expire(key: string, seconds: number): number {
        const entry = this.live(key);
        if (!entry) return 0;
        this.dirty.add(key);
        if (seconds <= 0) {
            this.data.delete(key);
            return 1;
        }
        entry.expiresAt = this.now() + Math.floor(seconds) * 1000;
        return 1;
    }

    pexpire(key: string, ms: number): number {
        const entry = this.live(key);
        if (!entry) return 0;
        this.dirty.add(key);
        if (ms <= 0) {
            this.data.delete(key);
            return 1;
        }
        entry.expiresAt = this.now() + Math.floor(ms);
        return 1;
    }

    /** -2 = no such key, -1 = no expiry, else whole seconds left (rounded like Redis). */
    ttl(key: string): number {
        const entry = this.live(key);
        if (!entry) return -2;
        if (entry.expiresAt === null) return -1;
        return Math.round((entry.expiresAt - this.now()) / 1000);
    }

    pttl(key: string): number {
        const entry = this.live(key);
        if (!entry) return -2;
        if (entry.expiresAt === null) return -1;
        return entry.expiresAt - this.now();
    }

    type(key: string): string {
        return this.live(key)?.type ?? 'none';
    }

    /** All live keys matching a glob, in insertion order (SCAN's order is unspecified anyway). */
    keys(pattern = '*'): string[] {
        const re = globToRegExp(pattern);
        const out: string[] = [];
        for (const key of [...this.data.keys()]) {
            if (this.live(key) && re.test(key)) out.push(key);
        }
        return out;
    }

    /** [seconds, microseconds] as strings, like Redis TIME. */
    time(): [string, string] {
        const ms = this.now();
        return [String(Math.floor(ms / 1000)), String((ms % 1000) * 1000)];
    }

    // ── strings ──────────────────────────────────────────────────────────

    get(key: string): string | null {
        return this.typed(key, 'string')?.value ?? null;
    }

    /** SET with EX/PX/NX/XX/KEEPTTL. Returns 'OK', or null when NX/XX blocked it. */
    set(key: string, value: string, opts: SetOptions = {}): 'OK' | null {
        const existing = this.live(key);
        if (opts.NX && existing) return null;
        if (opts.XX && !existing) return null;
        let expiresAt: number | null = null;
        if (opts.EX !== undefined) expiresAt = this.now() + Math.floor(opts.EX) * 1000;
        else if (opts.PX !== undefined) expiresAt = this.now() + Math.floor(opts.PX);
        else if (opts.KEEPTTL && existing) expiresAt = existing.expiresAt;
        this.data.set(key, { type: 'string', value: String(value), expiresAt });
        this.dirty.add(key);
        return 'OK';
    }

    setnx(key: string, value: string): number {
        return this.set(key, value, { NX: true }) === 'OK' ? 1 : 0;
    }

    mget(keys: string[]): Array<string | null> {
        return keys.map((k) => {
            const entry = this.live(k);
            return entry && entry.type === 'string' ? entry.value : null;
        });
    }

    incrby(key: string, by: number): number {
        const entry = this.typed(key, 'string');
        const current = entry ? Number(entry.value) : 0;
        if (!Number.isInteger(current)) throw new Error('ERR value is not an integer or out of range');
        const next = current + by;
        this.dirty.add(key);
        if (entry) entry.value = String(next);
        else this.data.set(key, { type: 'string', value: String(next), expiresAt: null });
        return next;
    }

    incr(key: string): number {
        return this.incrby(key, 1);
    }

    // ── sets ─────────────────────────────────────────────────────────────

    sadd(key: string, ...members: string[]): number {
        let entry = this.typed(key, 'set');
        if (!entry) {
            entry = { type: 'set', value: new Set(), expiresAt: null };
            this.data.set(key, entry);
        }
        this.touch(key, entry);
        let added = 0;
        for (const m of members) {
            if (!entry.value.has(m)) {
                entry.value.add(m);
                added++;
            }
        }
        return added;
    }

    srem(key: string, ...members: string[]): number {
        const entry = this.typed(key, 'set');
        if (!entry) return 0;
        let removed = 0;
        for (const m of members) if (entry.value.delete(m)) removed++;
        if (removed) this.touch(key, entry);
        this.dropIfEmpty(key, entry);
        return removed;
    }

    smembers(key: string): string[] {
        return [...(this.typed(key, 'set')?.value ?? [])];
    }

    sismember(key: string, member: string): number {
        return this.typed(key, 'set')?.value.has(member) ? 1 : 0;
    }

    scard(key: string): number {
        return this.typed(key, 'set')?.value.size ?? 0;
    }

    // ── sorted sets ──────────────────────────────────────────────────────

    private sortedMembers(key: string): ZMember[] {
        const entry = this.typed(key, 'zset');
        if (!entry) return [];
        return [...entry.value.entries()]
            .map(([value, score]) => ({ value, score }))
            .sort((a, b) => a.score - b.score || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    }

    zadd(key: string, members: ZMember[]): number {
        let entry = this.typed(key, 'zset');
        if (!entry) {
            entry = { type: 'zset', value: new Map(), expiresAt: null };
            this.data.set(key, entry);
        }
        this.touch(key, entry);
        let added = 0;
        for (const { value, score } of members) {
            if (!entry.value.has(value)) added++;
            entry.value.set(value, Number(score));
        }
        return added;
    }

    zrem(key: string, ...members: string[]): number {
        const entry = this.typed(key, 'zset');
        if (!entry) return 0;
        let removed = 0;
        for (const m of members) if (entry.value.delete(m)) removed++;
        if (removed) this.touch(key, entry);
        this.dropIfEmpty(key, entry);
        return removed;
    }

    zcard(key: string): number {
        return this.typed(key, 'zset')?.value.size ?? 0;
    }

    /** ZRANGE by rank; `rev` reverses the order first, as ZRANGE ... REV does. */
    zrangeWithScores(key: string, start: number, stop: number, rev = false): ZMember[] {
        const sorted = this.sortedMembers(key);
        if (rev) sorted.reverse();
        const b = rangeBounds(sorted.length, start, stop);
        return b ? sorted.slice(b[0], b[1] + 1) : [];
    }

    zrange(key: string, start: number, stop: number, rev = false): string[] {
        return this.zrangeWithScores(key, start, stop, rev).map((m) => m.value);
    }

    zrangebyscore(key: string, min: number, max: number, offset = 0, count = -1): string[] {
        const inRange = this.sortedMembers(key).filter((m) => m.score >= min && m.score <= max);
        const sliced = inRange.slice(offset, count < 0 ? undefined : offset + count);
        return sliced.map((m) => m.value);
    }

    zremrangebyrank(key: string, start: number, stop: number): number {
        const victims = this.zrange(key, start, stop);
        return victims.length ? this.zrem(key, ...victims) : 0;
    }

    zremrangebyscore(key: string, min: number, max: number): number {
        const victims = this.zrangebyscore(key, min, max);
        return victims.length ? this.zrem(key, ...victims) : 0;
    }

    // ── lists ────────────────────────────────────────────────────────────

    lpush(key: string, ...values: string[]): number {
        let entry = this.typed(key, 'list');
        if (!entry) {
            entry = { type: 'list', value: [], expiresAt: null };
            this.data.set(key, entry);
        }
        this.touch(key, entry);
        for (const v of values) entry.value.unshift(v);
        return entry.value.length;
    }

    lrange(key: string, start: number, stop: number): string[] {
        const list = this.typed(key, 'list')?.value ?? [];
        const b = rangeBounds(list.length, start, stop);
        return b ? list.slice(b[0], b[1] + 1) : [];
    }

    ltrim(key: string, start: number, stop: number): 'OK' {
        const entry = this.typed(key, 'list');
        if (!entry) return 'OK';
        const b = rangeBounds(entry.value.length, start, stop);
        this.touch(key, entry);
        entry.value = b ? entry.value.slice(b[0], b[1] + 1) : [];
        this.dropIfEmpty(key, entry);
        return 'OK';
    }

    llen(key: string): number {
        return this.typed(key, 'list')?.value.length ?? 0;
    }

    // ── persistence ──────────────────────────────────────────────────────

    private serialise(e: Entry): StoredEntry {
        const v = e.type === 'string' ? e.value : [...e.value];
        return { t: e.type, v, e: e.expiresAt };
    }

    /** Every live key, serialisable, for Durable Object storage. */
    snapshot(): StoreSnapshot {
        const entries: StoreSnapshot['entries'] = [];
        for (const key of this.keys('*')) entries.push([key, this.serialise(this.data.get(key) as Entry)]);
        return { v: 1, entries };
    }

    /** Replace the keyspace with a snapshot (or stored entries); clears pending changes. */
    restore(snap: StoreSnapshot): void {
        this.data.clear();
        this.dirty.clear();
        for (const [key, { t, v, e }] of snap.entries) {
            if (t === 'string') this.data.set(key, { type: 'string', value: v as string, expiresAt: e });
            else if (t === 'list') this.data.set(key, { type: 'list', value: [...(v as string[])], expiresAt: e });
            else if (t === 'set') this.data.set(key, { type: 'set', value: new Set(v as string[]), expiresAt: e });
            else this.data.set(key, { type: 'zset', value: new Map(v as Array<[string, number]>), expiresAt: e });
        }
    }

    /**
     * Keys changed since the last call, with their current entry (null = gone),
     * for write-through to Durable Object storage. Clears the change set.
     */
    takeChanges(): Array<[string, StoredEntry | null]> {
        const out: Array<[string, StoredEntry | null]> = [];
        for (const key of this.dirty) {
            const entry = this.data.get(key);
            out.push([key, entry ? this.serialise(entry) : null]);
        }
        this.dirty.clear();
        return out;
    }

    /** Remove every expired key now (the Durable Object calls this from an alarm). */
    purgeExpired(): number {
        let n = 0;
        for (const key of [...this.data.keys()]) {
            const entry = this.data.get(key) as Entry;
            if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
                this.data.delete(key);
                this.dirty.add(key);
                n++;
            }
        }
        return n;
    }

    /** Earliest pending expiry, for scheduling that alarm. */
    nextExpiry(): number | null {
        let next: number | null = null;
        for (const entry of this.data.values()) {
            if (entry.expiresAt !== null && (next === null || entry.expiresAt < next)) next = entry.expiresAt;
        }
        return next;
    }
}
