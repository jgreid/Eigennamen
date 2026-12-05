/**
 * Room status derived from the game key (REVIEW_2026-09 R8).
 *
 * The stored `room.status` is set to 'playing' when a game is persisted and was
 * never written again, so REST and the admin dashboard reported idle rooms as
 * playing forever. Rather than chase every game-over path (reveal, forfeit,
 * abandon, match end, cleanup) with another write, readers derive the status
 * from the game itself, which is always current:
 *
 *   no game          → 'waiting'
 *   game, not over   → 'playing'
 *   game over        → 'finished'
 */
import type { RedisClient } from '../../types';
import type { RoomStatus } from '../../types/room';
import { ROOM_STATUS } from '../../config/constants';
import { getRedis } from '../../config/redis';
import { withTimeout, TIMEOUTS } from '../../utils/timeout';

/** Pure mapping from a (possibly absent) game to the room status it implies. */
export function deriveRoomStatus(game: { gameOver?: unknown } | null | undefined): RoomStatus {
    if (!game) return ROOM_STATUS.WAITING;
    return game.gameOver === true ? ROOM_STATUS.FINISHED : ROOM_STATUS.PLAYING;
}

/**
 * Read the room's game key and derive its status. Only `gameOver` is needed,
 * so this parses the raw JSON instead of validating the whole game. An
 * unreadable game reads as 'waiting' (there is no usable game to be playing).
 */
export async function getRoomStatus(roomCode: string, redis: RedisClient = getRedis()): Promise<RoomStatus> {
    const raw = await withTimeout(
        redis.get(`room:${roomCode}:game`),
        TIMEOUTS.REDIS_OPERATION,
        `roomStatus-${roomCode}`
    );
    if (typeof raw !== 'string') return ROOM_STATUS.WAITING;
    try {
        const parsed: unknown = JSON.parse(raw);
        return deriveRoomStatus(parsed && typeof parsed === 'object' ? (parsed as { gameOver?: unknown }) : null);
    } catch {
        return ROOM_STATUS.WAITING;
    }
}
