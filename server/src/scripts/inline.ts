/**
 * Lua scripts written inline rather than as scripts/*.lua files. Kept in a
 * dependency-free module so the Redis emulator can map them to their twins
 * without importing the services that use them.
 */

/**
 * Atomically dequeue entries due for cleanup (ZRANGEBYSCORE + ZREM), so multiple
 * instances never process the same entry: each is removed before it is returned.
 * KEYS[1] schedule zset · ARGV: max score (now ms), limit. Used by
 * services/player/cleanup.ts; the Redis emulator's twin is redisEmulator/twins/inlineTwins.ts.
 */
export const DEQUEUE_CLEANUPS_SCRIPT = `
            local entries = redis.call('ZRANGEBYSCORE', KEYS[1], 0, ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
            if #entries == 0 then return {} end
            for _, entry in ipairs(entries) do
                redis.call('ZREM', KEYS[1], entry)
            end
            return entries
        `;

/** Trim schedule entries scored at or below ARGV[1]. KEYS[1] schedule zset. */
export const TRIM_CLEANUPS_SCRIPT = "return redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])";
