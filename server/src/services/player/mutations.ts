import type { Team, Role, Player, RedisClient } from '../../types';

import { getRedis } from '../../config/redis';
import logger from '../../utils/logger';
import { withTimeout, TIMEOUTS } from '../../utils/timeout';
import { REDIS_TTL } from '../../config/constants';
import { ServerError, ValidationError } from '../../errors/GameError';
import { parseJSON } from '../../utils/parseJSON';
import { sanitizeHtml } from '../../utils/sanitize';
import { SAFE_TEAM_SWITCH_SCRIPT, SET_ROLE_SCRIPT } from '../../scripts';
import { luaResultSchema } from './schemas';
import { getPlayer, updatePlayer, getTeamMembers } from '../playerService';

/**
 * Set player's team (atomic operation with optional empty-team check)
 *
 * Uses a single Lua script that handles both simple team changes and
 * safe team switches (preventing a team from becoming empty during active games).
 */
export async function setTeam(sessionId: string, team: Team | null, checkEmpty: boolean = false): Promise<Player> {
    const redis: RedisClient = getRedis();

    // Get player to determine room code and old team for the Lua script
    const existingPlayer = await getPlayer(sessionId);
    if (!existingPlayer) {
        throw new ServerError('Player not found');
    }

    const oldTeam = existingPlayer.team;
    const roomCode = existingPlayer.roomCode;

    if (!roomCode) {
        throw new ServerError('Player is not associated with a room');
    }

    const teamValue = team === null || team === undefined ? '__NULL__' : team;
    const teamSetKey = oldTeam ? `room:${roomCode}:team:${oldTeam}` : 'nonexistent:key';

    const result = (await withTimeout(
        redis.eval(SAFE_TEAM_SWITCH_SCRIPT, {
            keys: [`player:${sessionId}`, teamSetKey],
            arguments: [
                teamValue,
                sessionId,
                REDIS_TTL.PLAYER.toString(),
                Date.now().toString(),
                checkEmpty.toString(),
                roomCode,
            ],
        }),
        TIMEOUTS.REDIS_OPERATION,
        `setTeam-lua-${sessionId}`
    )) as string | null;

    if (!result) {
        throw new ServerError('Player not found');
    }

    try {
        const parsed = parseJSON(result, luaResultSchema, `setTeam lua for ${sessionId}`);

        if (parsed.success === false) {
            if (parsed.reason === 'TEAM_WOULD_BE_EMPTY') {
                throw new ValidationError(
                    `Cannot leave team ${oldTeam} - your team cannot be empty during an active game`
                );
            }
            // Defense-in-depth: Invalid team caught by Lua validation
            if (parsed.reason === 'INVALID_TEAM') {
                throw new ValidationError('Invalid team specified');
            }
            throw new ServerError('Failed to update player team');
        }

        if (!parsed.player) {
            throw new ServerError('Lua script returned success without player data');
        }
        logger.debug(`Player ${sessionId} team set to ${team}`);
        return parsed.player;
    } catch (e) {
        if (e instanceof ValidationError) {
            throw e;
        }
        logger.error('Failed to parse player data after team change', { sessionId, error: (e as Error).message });
        throw new ServerError('Failed to update player team');
    }
}

/**
 * Set player's role with atomic check to prevent race conditions
 * Uses Lua script for truly atomic role assignment
 * Enforces one spymaster and one clicker per team
 */
export async function setRole(sessionId: string, role: Role): Promise<Player> {
    const redis: RedisClient = getRedis();

    const player = await getPlayer(sessionId);
    if (!player) {
        throw new ServerError('Player not found');
    }

    if (!player.roomCode) {
        throw new ServerError('Player is not associated with a room');
    }

    // All roles (including spectator) go through the atomic Lua script to prevent
    // lost updates when a concurrent setTeam operation modifies the same player key.
    const result = (await withTimeout(
        redis.eval(SET_ROLE_SCRIPT, {
            keys: [`player:${sessionId}`, `room:${player.roomCode}:players`],
            arguments: [role, sessionId, REDIS_TTL.PLAYER.toString(), Date.now().toString()],
        }),
        TIMEOUTS.REDIS_OPERATION,
        `setRole-lua-${sessionId}`
    )) as string | null;

    if (!result) {
        throw new ServerError('Player not found');
    }

    try {
        const parsed = parseJSON(result, luaResultSchema, `setRole lua for ${sessionId}`);

        if (parsed.success === false) {
            if (parsed.reason === 'ROLE_TAKEN') {
                throw new ValidationError(
                    `${player.team} team already has a ${role} (${sanitizeHtml(parsed.existingNickname ?? '')})`
                );
            }
            if (parsed.reason === 'NO_TEAM') {
                throw new ValidationError('Must join a team before becoming ' + role);
            }
            // Defense-in-depth: Invalid role caught by Lua validation
            if (parsed.reason === 'INVALID_ROLE') {
                throw new ValidationError('Invalid role specified');
            }
            throw new ServerError('Failed to update player role');
        }

        if (!parsed.player) {
            throw new ServerError('Lua script returned success without player data');
        }
        logger.debug(`Player ${sessionId} role set to ${role}`);
        return parsed.player;
    } catch (e) {
        if (e instanceof ValidationError) {
            throw e;
        }
        logger.error('Failed to parse player data after role change', { sessionId, error: (e as Error).message });
        throw new ServerError('Failed to update player role');
    }
}

/** Outcome of {@link resolveReconnectSeatConflict} when the returning player was moved. */
export interface ReconnectSeatConflict {
    /** The returning player after the demotion. */
    player: Player;
    /** The seat they held before disconnecting. */
    demotedFrom: Role;
    /** Nickname of the connected human who holds that seat now. */
    heldBy: string;
}

/**
 * R4: a reconnecting human whose team-bound seat was taken by another
 * connected human while they were away is moved off it, so the team never has
 * two holders of one seat. `setRole.lua` deliberately lets a disconnected
 * holder's seat be taken (Bug #5: a dropped spymaster must not strand the
 * team for the 10-minute grace window), so without this both humans end up
 * with the key once the first one returns. A stand-in BOT is handled
 * separately: the returning human evicts it (`evictStandInBotIfAny`, P1-7).
 *
 * The returning player becomes an observer when they were the spymaster of a
 * live game — they have seen the key, and every other role change is locked
 * for them (P0-1), so this keeps the unmasked view without letting them act —
 * and a spectator otherwise. Returns null when there is no conflict.
 */
export async function resolveReconnectSeatConflict(
    sessionId: string,
    gameLive: boolean
): Promise<ReconnectSeatConflict | null> {
    const player = await getPlayer(sessionId);
    if (!player || player.isBot || !player.roomCode || !player.team) return null;
    const seat = player.role;
    if (seat !== 'spymaster' && seat !== 'clicker' && seat !== 'advisor') return null;

    const members = await getTeamMembers(player.roomCode, player.team);
    const holder = members.find((m) => m.sessionId !== sessionId && !m.isBot && m.connected && m.role === seat);
    if (!holder) return null;

    const newRole: Role = seat === 'spymaster' && gameLive ? 'observer' : 'spectator';
    const updated = await setRole(sessionId, newRole);
    logger.info(
        `Reconnect seat conflict in ${player.roomCode}: ${sessionId.substring(0, 8)} moved ${seat} -> ${newRole} ` +
            `(${player.team} ${seat} now held by ${holder.sessionId.substring(0, 8)})`
    );
    return { player: updated, demotedFrom: seat, heldBy: holder.nickname };
}

/**
 * Set player's nickname
 * Defense-in-depth validation for nickname
 */
export async function setNickname(sessionId: string, nickname: string): Promise<Player> {
    // Zod schema already validates and trims the nickname at the handler level;
    // defense-in-depth check here prevents empty nicknames if called from other paths.
    const trimmed = (nickname || '').trim();
    if (trimmed.length === 0) {
        throw new ValidationError('Nickname cannot be empty');
    }
    return updatePlayer(sessionId, { nickname: trimmed });
}
