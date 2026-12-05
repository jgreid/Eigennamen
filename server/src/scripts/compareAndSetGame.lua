-- compareAndSetGame.lua
-- Description: Optimistic compare-and-set for a game key (REVIEW_2026-09 R18).
-- Writes the new game JSON only if the stored value is still exactly the one the
-- caller read, preserving the key's remaining TTL. Replaces WATCH/MULTI/EXEC,
-- whose WATCH state is per connection and so is not isolated on the single
-- shared Redis client (another caller's EXEC clears it, and a write to another
-- caller's watched key aborts it).
--
-- KEYS[1]: Game key (room:{code}:game)
-- ARGV[1]: The raw JSON the caller read (expected current value)
-- ARGV[2]: The new game JSON to write
-- ARGV[3]: Fallback TTL in seconds when the key has no expiry (default 86400)
--
-- Returns: 1 when written; 0 when the stored value changed (caller retries);
--          -1 when the key no longer exists

local gameKey = KEYS[1]
local expected = ARGV[1]
local newValue = ARGV[2]
local fallbackTtl = tonumber(ARGV[3]) or 86400

local current = redis.call('GET', gameKey)
if not current then
    return -1
end
if current ~= expected then
    return 0
end

local ttl = redis.call('TTL', gameKey)
if ttl <= 0 then
    ttl = fallbackTtl
end
redis.call('SET', gameKey, newValue, 'EX', ttl)
return 1
