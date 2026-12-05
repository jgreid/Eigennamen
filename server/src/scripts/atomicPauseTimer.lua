-- atomicPauseTimer.lua
-- Description: Atomically pauses a running timer by recording remaining time and setting a paused-state TTL.
--
-- KEYS[1]: Timer key
-- ARGV[1]: Current timestamp (ms)
-- ARGV[2]: Paused timer TTL (seconds)
--
-- Returns: JSON `{remainingSeconds}` on success, JSON `{error: 'CODE'}` on failure

-- Fallback clock (R21): Redis server time in ms when the caller omits ARGV
local function serverNowMs()
    local t = redis.call('TIME')
    return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local timerKey = KEYS[1]
local nowMs = tonumber(ARGV[1]) or serverNowMs()
local pausedTimerTTL = tonumber(ARGV[2]) or 86400
local timerData = redis.call('GET', timerKey)
if not timerData then
    return nil
end

local ok, timer = pcall(cjson.decode, timerData)
if not ok then
    return cjson.encode({error = 'CORRUPTED_DATA'})
end

-- Already paused
if timer.paused then
    return cjson.encode({error = 'ALREADY_PAUSED'})
end

-- Calculate remaining time
local remainingMs = timer.endTime - nowMs
if remainingMs <= 0 then
    -- Timer already expired — clean it up
    redis.call('DEL', timerKey)
    return cjson.encode({error = 'EXPIRED'})
end

local remainingSeconds = math.ceil(remainingMs / 1000)

-- Atomically update timer to paused state
timer.paused = true
timer.remainingWhenPaused = remainingSeconds
timer.pausedAt = nowMs

redis.call('SET', timerKey, cjson.encode(timer), 'EX', pausedTimerTTL)

return cjson.encode({remainingSeconds = remainingSeconds})
