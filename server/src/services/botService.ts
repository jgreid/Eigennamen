/**
 * Bot lifecycle: a bot is an ordinary Redis Player record (isBot:true) with no
 * socket. It joins the room's player + team sets exactly like a human so
 * getPlayersInRoom / getTeamMembers include it, and carries a small config blob
 * (bot:{sessionId}:cfg) the controller reads to pick a strategy. Bots stay
 * connected:true so the disconnect GC never reaps them.
 */
import type { Team, Role, Player, RedisClient } from '../types';

import { randomUUID } from 'crypto';
import { getRedis } from '../config/redis';
import logger from '../utils/logger';
import { withTimeout, TIMEOUTS } from '../utils/timeout';
import { REDIS_TTL, ROOM_MAX_PLAYERS } from '../config/constants';
import { RoomError, ValidationError, PlayerError, ServerError } from '../errors/GameError';
import { tryParseJSON } from '../utils/parseJSON';
import * as playerService from './playerService';
import { hashString } from './game/boardGenerator';
import { strategyLabel } from '../bots/strategies/registry';
import { botConfigSchema } from '../validators/botSchemas';
import { ATOMIC_JOIN_SCRIPT } from '../scripts';
import { withLock } from '../utils/distributedLock';
import { BOT_LOCK_BUDGETS, MANAGEMENT_LOCK_RETRIES } from '../utils/lockBudgets';
import type { BotConfig } from '../bots/strategies/types';
import { noteRoomHasBot, noteBotRemoved } from '../bots/botRoomCache';

export interface AddBotOptions {
    team: Team;
    role: Extract<Role, 'spymaster' | 'clicker' | 'advisor'>;
    strategyId: string;
    skillPreset: string;
    nickname?: string;
}

const botCfgKey = (sessionId: string): string => `bot:${sessionId}:cfg`;

function shortId(): string {
    return randomUUID().replace(/-/g, '').slice(0, 4);
}

/**
 * Add a bot to a room as a fully-fledged player on a given team + role.
 * Returns the created bot Player.
 */
export async function addBot(roomCode: string, opts: AddBotOptions): Promise<Player> {
    // Serialize concurrent bot adds for a room so the seat-occupancy check below
    // (a read-then-join) can't be passed by two simultaneous bot:add calls that
    // then both seat the same team+role. A racing human player:setRole is still
    // rejected independently by SET_ROLE_SCRIPT's ROLE_TAKEN check against the
    // (connected) bot, so the remaining unlocked window is the narrow
    // simultaneous-first-claim case, which yields only a dormant duplicate seat.
    return withLock(`bot-manage:${roomCode}`, () => addBotLocked(roomCode, opts), {
        lockTimeout: BOT_LOCK_BUDGETS.ADD,
        maxRetries: MANAGEMENT_LOCK_RETRIES,
    });
}

async function addBotLocked(roomCode: string, opts: AddBotOptions): Promise<Player> {
    const redis: RedisClient = getRedis();

    // Enforce the same one-spymaster/one-clicker-per-team invariant the human
    // setRole path enforces (SET_ROLE_SCRIPT → ROLE_TAKEN). Without this a host
    // could seat a bot on a role a human (or another bot) already holds, and the
    // game logic that resolves the acting seat via members.find(role) would then
    // drive a contested seat. Mirrors the ValidationError message setRole produces.
    const existingMembers = await playerService.getTeamMembers(roomCode, opts.team);
    const occupant = existingMembers.find((p) => p.connected && p.role === opts.role);
    if (occupant) {
        throw new ValidationError(`${opts.team} team already has a ${opts.role} (${occupant.nickname})`);
    }

    const sessionId = `bot-${randomUUID()}`;
    const nickname = opts.nickname?.trim() || `${strategyLabel(opts.strategyId)} Bot ${shortId()}`;

    const now = Date.now();
    const player: Player = {
        sessionId,
        roomCode,
        nickname,
        team: opts.team,
        role: opts.role,
        isHost: false,
        connected: true,
        isBot: true,
        createdAt: now,
        connectedAt: now,
        lastSeen: now,
    };

    const config: BotConfig = {
        strategyId: opts.strategyId,
        skillPreset: opts.skillPreset,
        seed: hashString(sessionId),
    };

    const playersKey = `room:${roomCode}:players`;
    const teamKey = `room:${roomCode}:team:${opts.team}`;

    // Atomic capacity check + player record + set insertion, using the SAME
    // primitive a human join uses. This serialises against concurrent bot:add
    // and room:join events so the room can never exceed ROOM_MAX_PLAYERS (the
    // previous read-then-write was a TOCTOU that two rapid adds could both pass).
    const result = (await withTimeout(
        redis.eval(ATOMIC_JOIN_SCRIPT, {
            keys: [playersKey, `room:${roomCode}`],
            arguments: [
                ROOM_MAX_PLAYERS.toString(),
                sessionId,
                JSON.stringify(player),
                `player:${sessionId}`,
                REDIS_TTL.PLAYER.toString(),
            ],
        }),
        TIMEOUTS.REDIS_OPERATION,
        `addBot-join-${sessionId}`
    )) as number;

    if (result === -2) {
        throw RoomError.notFound(roomCode);
    }
    if (result === 0) {
        throw RoomError.full(roomCode);
    }
    if (result !== 1) {
        // -1 (already a member) cannot happen for a fresh UUID; treat anything
        // other than success as a server error rather than leaving a half-bot.
        throw new ServerError(`Failed to add bot (join result ${result})`);
    }

    // Follow-up writes: team-set membership + the strategy config blob. If either
    // fails, roll the bot back so we never leave a player in the room set that the
    // controller can't drive (no cfg) or a seat with no team membership.
    try {
        await Promise.all([
            withTimeout(redis.sAdd(teamKey, sessionId), TIMEOUTS.REDIS_OPERATION, `addBot-sAddTeam-${sessionId}`),
            withTimeout(
                redis.set(botCfgKey(sessionId), JSON.stringify(config), { EX: REDIS_TTL.ROOM }),
                TIMEOUTS.REDIS_OPERATION,
                `addBot-setCfg-${sessionId}`
            ),
        ]);
        await withTimeout(
            redis.expire(teamKey, REDIS_TTL.ROOM),
            TIMEOUTS.REDIS_OPERATION,
            `addBot-expireTeam-${sessionId}`
        );
    } catch (err) {
        await rollbackBot(redis, roomCode, opts.team, sessionId);
        throw err;
    }

    // The room now has a bot — tell the controller's botful-room cache so its
    // tick fast-path drives this room instead of skipping it (E3).
    noteRoomHasBot(roomCode);

    logger.info(`Bot ${nickname} (${sessionId}) added to room ${roomCode} as ${opts.team} ${opts.role}`);
    return player;
}

/**
 * Best-effort cleanup of a partially-created bot. Each delete is independent and
 * swallows its own error — rollback must never mask the original failure.
 */
async function rollbackBot(redis: RedisClient, roomCode: string, team: Team, sessionId: string): Promise<void> {
    const ops: Promise<unknown>[] = [
        redis.sRem(`room:${roomCode}:players`, sessionId),
        redis.sRem(`room:${roomCode}:team:${team}`, sessionId),
        redis.del(`player:${sessionId}`),
        redis.del(botCfgKey(sessionId)),
    ];
    const settled = await Promise.allSettled(ops);
    for (const r of settled) {
        if (r.status === 'rejected') {
            logger.warn(`addBot rollback step failed for ${sessionId}`, { error: String(r.reason) });
        }
    }
}

/**
 * Remove a bot from a room. Throws if the session is not a bot in this room.
 */
export async function removeBot(roomCode: string, sessionId: string): Promise<void> {
    // Same per-room lock as addBot so a remove can't interleave with an add's
    // seat-occupancy check, and so the controller's pre-apply seat re-check
    // (botMayStillAct) and this removal serialize on the room (R19).
    return withLock(`bot-manage:${roomCode}`, () => removeBotLocked(roomCode, sessionId), {
        lockTimeout: BOT_LOCK_BUDGETS.REMOVE,
        maxRetries: MANAGEMENT_LOCK_RETRIES,
    });
}

async function removeBotLocked(roomCode: string, sessionId: string): Promise<void> {
    const redis: RedisClient = getRedis();

    const player = await playerService.getPlayer(sessionId);
    if (!player || player.roomCode !== roomCode) {
        throw PlayerError.notFound(sessionId);
    }
    if (!player.isBot) {
        throw new ValidationError('Target is not a bot');
    }

    await playerService.removePlayer(sessionId);
    await withTimeout(redis.del(botCfgKey(sessionId)), TIMEOUTS.REDIS_OPERATION, `removeBot-delCfg-${sessionId}`);

    // The room may no longer have any bot — revert the cache to "unknown" so the
    // controller re-resolves once on the next mutation rather than assuming (E3).
    noteBotRemoved(roomCode);

    logger.info(`Bot ${sessionId} removed from room ${roomCode}`);
}

/**
 * Read a bot's persisted config (null if missing/corrupt).
 *
 * Reading also extends the config's TTL: the live bot controller calls this
 * immediately before every bot action, so an actively-playing bot keeps its
 * config lease fresh and never gets stranded in a long-lived (TTL-refreshed)
 * room, while a config in an idle/abandoned room still ages out with the room.
 */
export async function getBotConfig(sessionId: string): Promise<BotConfig | null> {
    const redis: RedisClient = getRedis();
    const key = botCfgKey(sessionId);
    const raw = await withTimeout(redis.get(key), TIMEOUTS.REDIS_OPERATION, `getBotConfig-${sessionId}`);
    if (!raw) return null;
    // Best-effort lease renewal — never let a TTL refresh failure break the read.
    void withTimeout(
        redis.expire(key, REDIS_TTL.ROOM),
        TIMEOUTS.REDIS_OPERATION,
        `getBotConfig-ttl-${sessionId}`
    ).catch(() => {
        /* non-critical */
    });
    return tryParseJSON(raw, botConfigSchema, `bot config ${sessionId}`) as BotConfig | null;
}
