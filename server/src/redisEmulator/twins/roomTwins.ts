/**
 * Twins of the room-level scripts: create, join, settings, host transfer and
 * orphan cleanup.
 */
import type { LuaTwin } from './types';

import { decodeTable, encodeResult, errorReply, toNumber } from './types';

// atomicCreateRoom.lua · KEYS: room, players, player? · ARGV: room JSON, ttl (86400), player JSON?, player ttl?, session id?
export const atomicCreateRoomTwin: LuaTwin = (store, keys, argv) => {
    const [roomKey, playersKey, playerKey] = keys as [string, string, string | undefined];
    const ttl = toNumber(argv[1]) ?? 86400;
    const playerData = argv[2];
    const playerTtl = toNumber(argv[3]);
    const sessionId = argv[4];
    if (store.setnx(roomKey, argv[0] as string) === 0) return 0;
    store.expire(roomKey, ttl);
    store.del(playersKey);
    if (playerKey !== undefined && playerData !== undefined && playerTtl !== null && sessionId !== undefined) {
        store.set(playerKey, playerData, { EX: playerTtl });
        store.sadd(playersKey, sessionId);
        store.expire(playersKey, ttl);
    }
    return 1;
};

// atomicJoin.lua · KEYS: players, room · ARGV: max (20), session id, player JSON, player key, player ttl (86400)
export const atomicJoinTwin: LuaTwin = (store, keys, argv) => {
    const [playersKey, roomKey] = keys as [string, string];
    const maxPlayers = toNumber(argv[0]) ?? 20;
    const sessionId = argv[1] as string;
    const playerData = argv[2];
    const playerTtl = toNumber(argv[4]) ?? 86400;
    if (store.exists(roomKey) === 0) return -2;
    if (store.sismember(playersKey, sessionId) === 1) return -1;
    if (store.scard(playersKey) >= maxPlayers) return 0;
    if (playerData !== undefined && playerData !== '') store.set(argv[3] as string, playerData, { EX: playerTtl });
    store.sadd(playersKey, sessionId);
    const roomTtl = store.ttl(roomKey);
    if (roomTtl > 0) store.expire(playersKey, roomTtl);
    return 1;
};

const SETTING_FIELDS = ['teamNames', 'turnTimer', 'allowSpectators', 'gameMode'] as const;

// atomicUpdateSettings.lua · KEYS[1] room · ARGV: session id, settings JSON, ttl (86400)
export const atomicUpdateSettingsTwin: LuaTwin = (store, keys, argv) => {
    const roomKey = keys[0] as string;
    const ttl = toNumber(argv[2]) ?? 86400;
    const raw = store.get(roomKey);
    if (raw === null) return errorReply('ROOM_NOT_FOUND');
    const room = decodeTable(raw);
    if (!room) return errorReply('CORRUPTED_DATA');
    if (room['hostSessionId'] !== argv[0]) return errorReply('NOT_HOST');
    const updates = decodeTable(argv[1] ?? '');
    if (!updates) return errorReply('CORRUPTED_DATA');
    if (room['settings'] === undefined || room['settings'] === false) room['settings'] = {};
    const settings = room['settings'] as Record<string, unknown>;
    // `~= nil`: a JSON null in the update is applied (cjson.null is not nil).
    for (const field of SETTING_FIELDS) {
        if (updates[field] !== undefined) settings[field] = updates[field];
    }
    store.set(roomKey, JSON.stringify(room), { EX: ttl });
    return encodeResult({ success: true, settings });
};

const fail = (reason: string): string => encodeResult({ success: false, reason });

// hostTransfer.lua · KEYS: old host, new host, room · ARGV: new host session id, ttl (86400), now (0)
export const hostTransferTwin: LuaTwin = (store, keys, argv) => {
    const [oldHostKey, newHostKey, roomKey] = keys as [string, string, string];
    const ttl = toNumber(argv[1]) ?? 86400;
    const now = toNumber(argv[2]) ?? 0;
    const oldRaw = store.get(oldHostKey);
    if (oldRaw === null) return fail('OLD_HOST_NOT_FOUND');
    const newRaw = store.get(newHostKey);
    if (newRaw === null) return fail('NEW_HOST_NOT_FOUND');
    const roomRaw = store.get(roomKey);
    if (roomRaw === null) return fail('ROOM_NOT_FOUND');
    const oldHost = decodeTable(oldRaw);
    const newHost = decodeTable(newRaw);
    const room = decodeTable(roomRaw);
    if (!oldHost || !newHost || !room) return fail('CORRUPTED_DATA');
    oldHost['isHost'] = false;
    oldHost['lastSeen'] = now;
    newHost['isHost'] = true;
    newHost['lastSeen'] = now;
    room['hostSessionId'] = argv[0];
    store.set(oldHostKey, JSON.stringify(oldHost), { EX: ttl });
    store.set(newHostKey, JSON.stringify(newHost), { EX: ttl });
    let roomTtl = store.ttl(roomKey);
    if (roomTtl <= 0) roomTtl = 86400;
    store.set(roomKey, JSON.stringify(room), { EX: roomTtl });
    return encodeResult({ success: true, oldHost, newHost });
};

// safeCleanupOrphans.lua · KEYS: players, red team, blue team · ARGV: count, session ids...
export const safeCleanupOrphansTwin: LuaTwin = (store, keys, argv) => {
    const [playersKey, redKey, blueKey] = keys as [string, string, string];
    const count = toNumber(argv[0]);
    if (count === null || count < 1) return 0;
    let cleaned = 0;
    for (let i = 1; i <= count; i++) {
        const sessionId = argv[i] as string;
        if (store.get(`player:${sessionId}`) !== null) continue;
        store.srem(playersKey, sessionId);
        store.srem(redKey, sessionId);
        store.srem(blueKey, sessionId);
        store.del(`session:${sessionId}:socket`);
        cleaned++;
    }
    return cleaned;
};
