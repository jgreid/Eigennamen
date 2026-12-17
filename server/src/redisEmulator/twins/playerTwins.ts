/**
 * Twins of the player-record scripts. Player records are JSON objects; a field
 * Lua sets to `cjson.null` is written as JSON null here too, and a field read
 * from the record follows Lua truthiness (luaTruthy: JSON null is truthy).
 * `undefined` stands for Lua nil throughout, `null` for cjson.null.
 */
import type { LuaTwin } from './types';

import { decodeTable, encodeResult, luaTruthy, serverNowMs, toNumber } from './types';

const TEAM_ROLES = new Set(['spymaster', 'clicker', 'advisor']);
const ROLES = new Set([...TEAM_ROLES, 'observer', 'spectator']);

const fail = (reason: string, extra: Record<string, unknown> = {}): string =>
    encodeResult({ success: false, reason, ...extra });

// updatePlayer.lua · KEYS[1] player · ARGV: updates JSON, ttl (86400), now (TIME)
export const updatePlayerTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const ttl = toNumber(argv[1]) ?? 86400;
    const now = toNumber(argv[2]) ?? serverNowMs(store);
    const raw = store.get(key);
    if (raw === null) return null;
    const player = decodeTable(raw);
    if (!player) return 'CORRUPTED_DATA';
    const updates = decodeTable(argv[0] ?? '');
    if (!updates) return 'CORRUPTED_DATA';
    Object.assign(player, updates);
    player['lastSeen'] = now;
    const encoded = JSON.stringify(player);
    store.set(key, encoded, { EX: ttl });
    return encoded;
};

// setRole.lua · KEYS: player, room players set · ARGV: role, session id, ttl (86400), now (TIME)
export const setRoleTwin: LuaTwin = (store, keys, argv) => {
    const [playerKey, roomPlayersKey] = keys as [string, string];
    const newRole = argv[0] as string;
    const sessionId = argv[1];
    const ttl = toNumber(argv[2]) ?? 86400;
    const now = toNumber(argv[3]) ?? serverNowMs(store);
    if (!ROLES.has(newRole)) return fail('INVALID_ROLE');
    const raw = store.get(playerKey);
    if (raw === null) return null;
    const player = decodeTable(raw);
    if (!player) return fail('CORRUPTED_DATA');
    if (TEAM_ROLES.has(newRole)) {
        if (!luaTruthy(player['team']) || player['team'] === null) return fail('NO_TEAM');
        for (const memberId of store.smembers(roomPlayersKey)) {
            if (memberId === sessionId) continue;
            const memberRaw = store.get(`player:${memberId}`);
            if (memberRaw === null) continue;
            const member = decodeTable(memberRaw) ?? {};
            if (member['team'] === player['team'] && member['role'] === newRole && luaTruthy(member['connected'])) {
                return fail('ROLE_TAKEN', { existingNickname: member['nickname'] });
            }
        }
    }
    const oldRole = player['role'];
    player['role'] = newRole;
    player['lastSeen'] = now;
    store.set(playerKey, JSON.stringify(player), { EX: ttl });
    return encodeResult({ success: true, player, oldRole });
};

// safeTeamSwitch.lua · KEYS[1] player · ARGV: team|'__NULL__', session id, ttl, now, checkEmpty, room code
export const safeTeamSwitchTwin: LuaTwin = (store, keys, argv) => {
    const playerKey = keys[0] as string;
    const newTeam = argv[0] as string;
    const sessionId = argv[1] as string;
    const ttl = toNumber(argv[2]) ?? 86400;
    const now = toNumber(argv[3]) ?? serverNowMs(store);
    const checkEmpty = argv[4] === 'true';
    const roomCode = argv[5] as string;
    if (newTeam !== 'red' && newTeam !== 'blue' && newTeam !== '__NULL__') return fail('INVALID_TEAM');
    const raw = store.get(playerKey);
    if (raw === null) return null;
    const player = decodeTable(raw);
    if (!player) return fail('CORRUPTED_DATA');
    const oldTeam = player['team'];
    const oldRole = player['role'];
    const actualNewTeam = newTeam === '__NULL__' ? undefined : newTeam;
    const hadTeam = luaTruthy(oldTeam) && oldTeam !== null;

    if (checkEmpty && hadTeam && oldTeam !== actualNewTeam) {
        let otherConnected = 0;
        for (const memberId of store.smembers(`room:${roomCode}:team:${String(oldTeam)}`)) {
            if (memberId === sessionId) continue;
            const memberRaw = store.get(`player:${memberId}`);
            if (memberRaw === null) continue;
            if (luaTruthy((decodeTable(memberRaw) ?? {})['connected'])) otherConnected++;
        }
        if (otherConnected === 0) return fail('TEAM_WOULD_BE_EMPTY');
    }

    player['team'] = actualNewTeam ?? null;
    player['lastSeen'] = now;
    // Lua compares the decoded old value (nil, cjson.null or a string) with nil
    // or the new team string: a JSON-null team differs from nil here.
    if (oldTeam !== actualNewTeam && typeof oldRole === 'string' && TEAM_ROLES.has(oldRole)) {
        player['role'] = 'spectator';
    }
    store.set(playerKey, JSON.stringify(player), { EX: ttl });
    if (hadTeam) {
        const oldTeamKey = `room:${roomCode}:team:${String(oldTeam)}`;
        store.srem(oldTeamKey, sessionId);
        if (store.scard(oldTeamKey) === 0) store.del(oldTeamKey);
    }
    if (actualNewTeam !== undefined) {
        const newTeamKey = `room:${roomCode}:team:${actualNewTeam}`;
        store.sadd(newTeamKey, sessionId);
        store.expire(newTeamKey, ttl);
    }
    return encodeResult({ success: true, player });
};

// atomicCleanupDisconnectedPlayer.lua · KEYS[1] player · ARGV: session id
export const atomicCleanupDisconnectedPlayerTwin: LuaTwin = (store, keys, argv) => {
    const playerKey = keys[0] as string;
    const sessionId = argv[0] as string;
    const raw = store.get(playerKey);
    if (raw === null) return null;
    const player = decodeTable(raw);
    if (!player) {
        store.del(playerKey);
        return null;
    }
    if (luaTruthy(player['connected'])) return 'RECONNECTED';
    const roomCode = player['roomCode'];
    const team = player['team'];
    if (typeof roomCode === 'string' || typeof roomCode === 'number') {
        store.srem(`room:${roomCode}:players`, sessionId);
        if (typeof team === 'string' || typeof team === 'number') {
            store.srem(`room:${roomCode}:team:${team}`, sessionId);
        }
    }
    store.del(playerKey);
    store.del(`session:${sessionId}:socket`);
    return raw;
};
