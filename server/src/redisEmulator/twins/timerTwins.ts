/**
 * Twins of the turn-timer scripts and the room TTL refresh. Timer records are
 * the JSON written by timerService.startTimer: { startTime, endTime, duration,
 * instanceId, paused?, pausedAt?, remainingWhenPaused? }.
 */
import type { LuaTwin } from './types';

import { decodeTable, encodeResult, errorReply, luaTruthy, serverNowMs, toNumber } from './types';

type Timer = Record<string, unknown>;
const num = (v: unknown): number => v as number;

// atomicAddTime.lua · KEYS[1] timer · ARGV: seconds (0), instance id, now (TIME), ttl buffer (60)
export const atomicAddTimeTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const secondsToAdd = toNumber(argv[0]) ?? 0;
    const raw = store.get(key);
    if (raw === null) return null;
    const timer: Timer | null = decodeTable(raw);
    if (!timer) return 'CORRUPTED_DATA';
    if (luaTruthy(timer['paused'])) return null;
    const now = toNumber(argv[2]) ?? serverNowMs(store);
    if (num(timer['endTime']) - now <= 0) return null;
    const ttlBuffer = toNumber(argv[3]) ?? 60;
    const newEndTime = num(timer['endTime']) + secondsToAdd * 1000;
    const after = newEndTime - now;
    const remainingSeconds = after > 0 ? Math.ceil(after / 1000) : 0;
    timer['endTime'] = newEndTime;
    if (argv[1] === undefined) delete timer['instanceId'];
    else timer['instanceId'] = argv[1];
    store.set(key, JSON.stringify(timer), { EX: remainingSeconds + ttlBuffer });
    return encodeResult({ endTime: newEndTime, duration: timer['duration'], remainingSeconds });
};

// atomicTimerStatus.lua · KEYS[1] timer · ARGV: now (TIME)
export const atomicTimerStatusTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const now = toNumber(argv[0]) ?? serverNowMs(store);
    const raw = store.get(key);
    if (raw === null) return null;
    const timer = decodeTable(raw);
    if (!timer) return 'CORRUPTED_DATA';
    const base = { startTime: timer['startTime'], endTime: timer['endTime'], duration: timer['duration'] };
    if (luaTruthy(timer['paused']) && luaTruthy(timer['pausedAt']) && luaTruthy(timer['remainingWhenPaused'])) {
        if (now - num(timer['pausedAt']) >= num(timer['remainingWhenPaused']) * 1000) {
            store.del(key);
            return 'EXPIRED';
        }
        return encodeResult({
            ...base,
            remainingSeconds: timer['remainingWhenPaused'],
            expired: false,
            isPaused: true,
        });
    }
    const remainingMs = num(timer['endTime']) - now;
    const expired = remainingMs <= 0;
    return encodeResult({
        ...base,
        remainingSeconds: expired ? 0 : Math.ceil(remainingMs / 1000),
        expired,
        isPaused: false,
    });
};

// atomicPauseTimer.lua · KEYS[1] timer · ARGV: now (TIME), paused ttl (86400)
export const atomicPauseTimerTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const nowMs = toNumber(argv[0]) ?? serverNowMs(store);
    const pausedTtl = toNumber(argv[1]) ?? 86400;
    const raw = store.get(key);
    if (raw === null) return null;
    const timer = decodeTable(raw);
    if (!timer) return errorReply('CORRUPTED_DATA');
    if (luaTruthy(timer['paused'])) return errorReply('ALREADY_PAUSED');
    const remainingMs = num(timer['endTime']) - nowMs;
    if (remainingMs <= 0) {
        store.del(key);
        return errorReply('EXPIRED');
    }
    const remainingSeconds = Math.ceil(remainingMs / 1000);
    timer['paused'] = true;
    timer['remainingWhenPaused'] = remainingSeconds;
    timer['pausedAt'] = nowMs;
    store.set(key, JSON.stringify(timer), { EX: pausedTtl });
    return encodeResult({ remainingSeconds });
};

// atomicResumeTimer.lua · KEYS[1] timer · ARGV: now (TIME)
export const atomicResumeTimerTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const nowMs = toNumber(argv[0]) ?? serverNowMs(store);
    const raw = store.get(key);
    if (raw === null) return null;
    const timer = decodeTable(raw);
    if (!timer) return errorReply('CORRUPTED_DATA');
    if (!luaTruthy(timer['paused'])) return errorReply('NOT_PAUSED');
    const remainingSeconds = timer['remainingWhenPaused'];
    if (!luaTruthy(remainingSeconds) || num(remainingSeconds) <= 0) return errorReply('INVALID_REMAINING');
    if (luaTruthy(timer['pausedAt'])) {
        const pausedFor = nowMs - num(timer['pausedAt']);
        const hadRemaining = num(remainingSeconds) * 1000;
        if (pausedFor >= hadRemaining) {
            store.del(key);
            return encodeResult({ expired: true, pausedFor, hadRemaining });
        }
    }
    return encodeResult({ expired: false, remainingSeconds });
};

// atomicExpireTimer.lua · KEYS[1] timer · ARGV: expected endTime
export const atomicExpireTimerTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const expected = toNumber(argv[0]);
    const raw = store.get(key);
    if (raw === null) return 'GONE';
    const timer = decodeTable(raw);
    if (!timer) {
        store.del(key);
        return 'CORRUPTED_DATA';
    }
    if (luaTruthy(timer['paused'])) return 'PAUSED';
    if (expected === null || timer['endTime'] !== expected) return 'SUPERSEDED';
    store.del(key);
    return 'EXPIRED';
};

// atomicRefreshTtl.lua · KEYS: room, players, game, red team, blue team · ARGV: ttl (86400)
export const atomicRefreshTtlTwin: LuaTwin = (store, keys, argv) => {
    const [roomKey, playersKey, gameKey, redKey, blueKey] = keys as [string, string, string, string, string];
    const ttl = toNumber(argv[0]) ?? 86400;
    const touch = (k: string): void => {
        if (store.exists(k) === 1) store.expire(k, ttl);
    };
    touch(roomKey);
    if (store.exists(playersKey) === 1) {
        store.expire(playersKey, ttl);
        for (const sessionId of store.smembers(playersKey)) {
            touch(`player:${sessionId}`);
            touch(`session:auth:${sessionId}`);
        }
    }
    touch(gameKey);
    touch(redKey);
    touch(blueKey);
    return 1;
};
