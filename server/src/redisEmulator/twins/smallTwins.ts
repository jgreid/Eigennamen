/**
 * Twins of the short single-purpose scripts: rate limit, locks, reconnect
 * tokens, socket mapping, room status, game persistence and history.
 */
import type { LuaTwin } from './types';

import { toNumber } from './types';

// atomicRateLimit.lua · KEYS[1] counter · ARGV: window seconds (default 60)
export const atomicRateLimitTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const ttl = toNumber(argv[0]) ?? 60;
    const count = store.incr(key);
    if (count === 1) store.expire(key, ttl);
    return count;
};

// releaseLock.lua · KEYS[1] lock · ARGV: owner id
export const releaseLockTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    return store.get(key) === argv[0] ? store.del(key) : 0;
};

// extendLock.lua · KEYS[1] lock · ARGV: owner id, ttl ms
export const extendLockTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const ttl = toNumber(argv[1]);
    if (ttl === null || ttl <= 0) return 0;
    return store.get(key) === argv[0] ? store.pexpire(key, ttl) : 0;
};

// invalidateToken.lua · KEYS[1] reconnect:session:<sid>
export const invalidateTokenTwin: LuaTwin = (store, keys) => {
    const sessionKey = keys[0] as string;
    const existing = store.get(sessionKey);
    if (existing === null) return 0;
    store.del(`reconnect:token:${existing}`);
    store.del(sessionKey);
    return 1;
};

// cleanupOrphanedToken.lua · KEYS[1] reconnect:session:<sid>, KEYS[2] player:<sid>
export const cleanupOrphanedTokenTwin: LuaTwin = (store, keys) => {
    const sessionKey = keys[0] as string;
    if (store.get(keys[1] as string) !== null) return 0;
    const tokenId = store.get(sessionKey);
    if (tokenId !== null) store.del(`reconnect:token:${tokenId}`);
    store.del(sessionKey);
    return 1;
};

// atomicSetRoomStatus.lua · KEYS[1] room · ARGV: status, ttl (default 86400)
export const atomicSetRoomStatusTwin: LuaTwin = (store, keys, argv) => {
    const roomKey = keys[0] as string;
    const ttl = toNumber(argv[1]) ?? 86400;
    const raw = store.get(roomKey);
    if (raw === null) return null;
    let room: Record<string, unknown>;
    try {
        room = JSON.parse(raw) as Record<string, unknown>;
    } catch {
        return 'CORRUPTED_DATA';
    }
    room['status'] = argv[0];
    store.set(roomKey, JSON.stringify(room), { EX: ttl });
    return 'OK';
};

// atomicGenerateReconnectToken.lua · KEYS[1] session key, KEYS[2] token key · ARGV: token, data, ttl (300)
export const atomicGenerateReconnectTokenTwin: LuaTwin = (store, keys, argv) => {
    const existing = store.get(keys[0] as string);
    if (existing !== null) return existing;
    const ttl = toNumber(argv[2]) ?? 300;
    store.set(keys[0] as string, argv[0] as string, { EX: ttl });
    store.set(keys[1] as string, argv[1] as string, { EX: ttl });
    return argv[0];
};

function decodeObject(raw: string): Record<string, unknown> | null {
    try {
        const v = JSON.parse(raw) as unknown;
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

// atomicPersistGameState.lua · KEYS: game, room, players set · ARGV: game JSON, ttl (86400)
export const atomicPersistGameStateTwin: LuaTwin = (store, keys, argv) => {
    const [gameKey, roomKey, playersKey] = keys as [string, string, string];
    const ttl = toNumber(argv[1]) ?? 86400;
    const raw = store.get(roomKey);
    if (raw === null) return 'NO_ROOM';
    const room = decodeObject(raw);
    if (!room) return 'NO_ROOM';
    room['status'] = 'playing';
    store.set(gameKey, argv[0] as string, { EX: ttl });
    store.set(roomKey, JSON.stringify(room), { EX: ttl });
    store.expire(playersKey, ttl);
    return 'OK';
};

// atomicSaveGameHistory.lua · KEYS: entry, index · ARGV: JSON, id, timestamp (0), ttl (86400), max (50)
export const atomicSaveGameHistoryTwin: LuaTwin = (store, keys, argv) => {
    const [gameKey, indexKey] = keys as [string, string];
    const timestamp = toNumber(argv[2]) ?? 0;
    const ttl = toNumber(argv[3]) ?? 86400;
    const maxHistory = toNumber(argv[4]) ?? 50;
    const id = argv[1] as string;
    store.set(gameKey, argv[0] as string, { EX: ttl });
    // ZADD NX: an existing member keeps its score.
    if (!store.zrangeWithScores(indexKey, 0, -1).some((m) => m.value === id)) {
        store.zadd(indexKey, [{ value: id, score: timestamp }]);
    }
    store.zremrangebyrank(indexKey, 0, -(maxHistory + 1));
    store.expire(indexKey, ttl);
    return 1;
};

// compareAndSetGame.lua · KEYS[1] game · ARGV: expected JSON, new JSON, fallback ttl (86400)
export const compareAndSetGameTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const fallbackTtl = toNumber(argv[2]) ?? 86400;
    const current = store.get(key);
    if (current === null) return -1;
    if (current !== argv[0]) return 0;
    let ttl = store.ttl(key);
    if (ttl <= 0) ttl = fallbackTtl;
    store.set(key, argv[1] as string, { EX: ttl });
    return 1;
};

// atomicRemovePlayer.lua · KEYS[1] player · ARGV: session id
export const atomicRemovePlayerTwin: LuaTwin = (store, keys, argv) => {
    const playerKey = keys[0] as string;
    const sessionId = argv[0] as string;
    const raw = store.get(playerKey);
    if (raw === null) return null;
    const player = decodeObject(raw);
    if (!player) {
        store.del(playerKey);
        return null;
    }
    const roomCode = player['roomCode'];
    const team = player['team'];
    // Lua truthiness: '' and 0 are truthy, so only an absent field skips the SREMs.
    if (typeof roomCode === 'string' || typeof roomCode === 'number') {
        store.srem(`room:${roomCode}:players`, sessionId);
        if (typeof team === 'string' || typeof team === 'number') {
            store.srem(`room:${roomCode}:team:${team}`, sessionId);
        }
    }
    store.del(playerKey);
    return raw;
};

// atomicValidateReconnectToken.lua · KEYS: token, session · ARGV: expected session id
export const atomicValidateReconnectTokenTwin: LuaTwin = (store, keys, argv) => {
    const [tokenKey, sessionKey] = keys as [string, string];
    const raw = store.get(tokenKey);
    if (raw === null) return 'NOT_FOUND';
    const parsed = decodeObject(raw);
    if (!parsed) return 'NOT_FOUND';
    if (parsed['sessionId'] !== argv[0]) return 'SESSION_MISMATCH';
    store.del(tokenKey);
    store.del(sessionKey);
    return raw;
};

// atomicSetSocketMapping.lua · KEYS: player, socket · ARGV: socket id, socket ttl (300), player ttl (86400), ip, now
export const atomicSetSocketMappingTwin: LuaTwin = (store, keys, argv) => {
    const [playerKey, socketKey] = keys as [string, string];
    const socketTtl = toNumber(argv[1]) ?? 300;
    const playerTtl = toNumber(argv[2]) ?? 86400;
    const lastIP = argv[3];
    const raw = store.get(playerKey);
    if (raw === null) return null;
    store.set(socketKey, argv[0] as string, { EX: socketTtl });
    if (lastIP !== '') {
        const player = decodeObject(raw);
        if (!player) return 'CORRUPTED_DATA';
        // Lua: assigning nil removes the field.
        if (lastIP === undefined) delete player['lastIP'];
        else player['lastIP'] = lastIP;
        const now = toNumber(argv[4]);
        if (now === null) delete player['lastSeen'];
        else player['lastSeen'] = now;
        store.set(playerKey, JSON.stringify(player), { EX: playerTtl });
    }
    return 1;
};
