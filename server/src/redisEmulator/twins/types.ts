import type { MemoryRedisStore } from '../store';

/**
 * A TypeScript twin of one Lua script: same KEYS/ARGV contract, same reply
 * (what node-redis `eval` would hand back: a string, number, null or array),
 * same writes to the keyspace. Runs synchronously on the emulator store, which
 * is atomic because the Durable Object handles one event at a time.
 */
export type LuaTwin = (store: MemoryRedisStore, keys: string[], argv: string[]) => unknown;

/** `tonumber(ARGV[i])` as Lua sees it: nil for missing, empty or non-numeric. */
export function toNumber(arg: string | undefined): number | null {
    if (arg === undefined) return null;
    const trimmed = arg.trim();
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
}

/** Redis `TIME` in milliseconds, the scripts' fallback clock (R21). */
export function serverNowMs(store: MemoryRedisStore): number {
    const [s, us] = store.time();
    return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

/**
 * cjson.encode of a result table: nullable fields are OMITTED rather than sent as
 * null (the Upstash contract in CLAUDE.md), so drop null/undefined values.
 */
export function encodeResult(result: Record<string, unknown>): string {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(result)) {
        if (v !== null && v !== undefined) out[k] = v;
    }
    return JSON.stringify(out);
}

export function errorReply(code: string): string {
    return JSON.stringify({ error: code });
}

/** Write back a JSON value keeping the key's TTL, or `defaultTtl` when it had none. */
export function saveKeepingTtl(
    store: MemoryRedisStore,
    key: string,
    value: unknown,
    currentTtl: number,
    defaultTtl: number
): void {
    store.set(key, JSON.stringify(value), { EX: currentTtl > 0 ? currentTtl : defaultTtl });
}

/**
 * Lua truthiness of a field read from a cjson-decoded table: only a missing
 * field (nil) and `false` are falsy. JSON null decodes to `cjson.null`, which is
 * truthy, and so are `0` and `''`.
 */
export function luaTruthy(value: unknown): boolean {
    return value !== undefined && value !== false;
}

/** `pcall(cjson.decode, raw)` for a table result; null when decoding fails or yields a non-table. */
export function decodeTable(raw: string): Record<string, unknown> | null {
    try {
        const v = JSON.parse(raw) as unknown;
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}
