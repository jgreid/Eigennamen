-- Fallback clock (R21): Redis server time in ms when the caller omits ARGV
local function serverNowMs()
    local t = redis.call('TIME')
    return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local playerKey = KEYS[1]
-- KEYS[2] is reserved (unused)
local newTeam = ARGV[1]
local sessionId = ARGV[2]
local ttl = tonumber(ARGV[3]) or 86400
local now = tonumber(ARGV[4]) or serverNowMs()
local checkEmpty = ARGV[5] == 'true'
local roomCode = ARGV[6]

-- Defense-in-depth: Validate team is one of allowed values
-- JS already validates via Zod schema, but Lua should also check
-- __NULL__ is a special sentinel value for leaving a team
local allowedTeams = {red = true, blue = true, ['__NULL__'] = true}
if not allowedTeams[newTeam] then
    return cjson.encode({success = false, reason = 'INVALID_TEAM'})
end

-- Get current player data
local playerData = redis.call('GET', playerKey)
if not playerData then
    return nil
end

local ok, player = pcall(cjson.decode, playerData)
if not ok then
    return cjson.encode({success = false, reason = 'CORRUPTED_DATA'})
end
local oldTeam = player.team
local oldRole = player.role

-- Determine actual new team value
local actualNewTeam = nil
if newTeam ~= '__NULL__' then
    actualNewTeam = newTeam
end

-- If we need to check for empty team (during active game with team change)
-- FIX: Derive team set key from the atomically-read oldTeam instead of using the
-- pre-passed KEYS[2] from JS, which could be stale due to a concurrent team switch.
if checkEmpty and oldTeam and oldTeam ~= cjson.null and oldTeam ~= actualNewTeam then
    -- Get all session IDs on the old team (key derived atomically from player data)
    local atomicTeamSetKey = 'room:' .. roomCode .. ':team:' .. oldTeam
    local teamMembers = redis.call('SMEMBERS', atomicTeamSetKey)
    local otherConnectedCount = 0

    for _, memberId in ipairs(teamMembers) do
        if memberId ~= sessionId then
            local memberData = redis.call('GET', 'player:' .. memberId)
            if memberData then
                local mOk, member = pcall(cjson.decode, memberData)
                if not mOk then member = {} end
                if member.connected then
                    otherConnectedCount = otherConnectedCount + 1
                end
            end
        end
    end

    -- If no other connected members would remain, reject the switch
    if otherConnectedCount == 0 then
        return cjson.encode({success = false, reason = 'TEAM_WOULD_BE_EMPTY'})
    end
end

-- Proceed with team change
if actualNewTeam then
    player.team = actualNewTeam
else
    player.team = cjson.null
end
player.lastSeen = now

-- Clear team-bound roles when switching teams. advisor is team-bound too
-- (setRole.lua enforces one advisor per team), so it must be demoted alongside
-- spymaster/clicker to preserve the one-holder-per-team invariant.
if oldTeam ~= actualNewTeam and (oldRole == 'spymaster' or oldRole == 'clicker' or oldRole == 'advisor') then
    player.role = 'spectator'
end

redis.call('SET', playerKey, cjson.encode(player), 'EX', ttl)

-- Atomic team set maintenance: remove from old team set if was on a team
if oldTeam and oldTeam ~= cjson.null then
    local oldTeamKey = 'room:' .. roomCode .. ':team:' .. oldTeam
    redis.call('SREM', oldTeamKey, sessionId)
    -- Clean up empty team sets
    if redis.call('SCARD', oldTeamKey) == 0 then
        redis.call('DEL', oldTeamKey)
    end
end

-- Add to new team set if joining a team
if actualNewTeam then
    local newTeamKey = 'room:' .. roomCode .. ':team:' .. actualNewTeam
    redis.call('SADD', newTeamKey, sessionId)
    redis.call('EXPIRE', newTeamKey, ttl)
end

return cjson.encode({success = true, player = player})
