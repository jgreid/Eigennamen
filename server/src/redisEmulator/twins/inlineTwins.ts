/**
 * Twins of the Lua scripts that live inline in TypeScript rather than in
 * scripts/*.lua (services/player/cleanup.ts).
 */
import type { LuaTwin } from './types';

import { toNumber } from './types';

// DEQUEUE_CLEANUPS_SCRIPT · KEYS[1] schedule zset · ARGV: max score, limit
export const dequeueCleanupsTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const entries = store.zrangebyscore(key, 0, toNumber(argv[0]) ?? 0, 0, toNumber(argv[1]) ?? -1);
    if (entries.length) store.zrem(key, ...entries);
    return entries;
};

// TRIM_CLEANUPS_SCRIPT · KEYS[1] schedule zset · ARGV: max score
export const trimCleanupsTwin: LuaTwin = (store, keys, argv) =>
    store.zremrangebyscore(keys[0] as string, 0, toNumber(argv[0]) ?? 0);
