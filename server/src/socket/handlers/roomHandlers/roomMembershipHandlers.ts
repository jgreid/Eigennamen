import type { Server } from 'socket.io';
import type { Room, Player, GameState, PlayerGameState, JoinRoomResult } from '../../../types';
import type { GameSocket, RoomContext } from '../types';
import type { RoomStats } from '../../../services/playerService';

import * as roomService from '../../../services/roomService';
import * as gameService from '../../../services/gameService';
import * as playerService from '../../../services/playerService';
import { roomCreateSchema, roomJoinSchema } from '../../../validators/schemas';
import logger from '../../../utils/logger';
import { ERROR_CODES, SOCKET_EVENTS } from '../../../config/constants';
import { createRoomHandler, createPreRoomHandler } from '../../contextHandler';
import { withTimeout, TIMEOUTS } from '../../../utils/timeout';
import { safeEmitToRoom } from '../../safeEmit';
import {
    sendTimerStatus,
    sendSpymasterViewIfNeeded,
    trackFailedJoinAttempt,
    computeFallbackStats,
    announceReconnectSeatConflict,
} from '../roomHandlerUtils';

interface RoomCreateInput {
    roomId: string;
    settings?: Record<string, unknown>;
}

interface RoomJoinInput {
    roomId: string;
    nickname: string;
}

/**
 * Tell a room that a member left: the updated roster (+ new host, if any) and
 * refreshed stats. Shared by room:leave and the cross-room join path (R5).
 */
async function announceDeparture(
    io: Server,
    roomCode: string,
    sessionId: string,
    newHostId: string | null
): Promise<void> {
    const remainingPlayers: Player[] = await playerService.getPlayersInRoom(roomCode);

    safeEmitToRoom(io, roomCode, SOCKET_EVENTS.ROOM_PLAYER_LEFT, {
        playerId: playerService.derivePlayerId(sessionId),
        newHost: newHostId ? playerService.derivePlayerId(newHostId) : null,
        players: playerService.toPublicPlayers(remainingPlayers || []),
    });

    // Broadcast updated stats so clients reflect the player departure
    const roomStats: RoomStats = await playerService.getRoomStats(roomCode, remainingPlayers);
    safeEmitToRoom(io, roomCode, SOCKET_EVENTS.ROOM_STATS_UPDATED, { stats: roomStats });
}

export default function roomMembershipHandlers(io: Server, socket: GameSocket): void {
    /**
     * Create a new room
     */
    socket.on(
        SOCKET_EVENTS.ROOM_CREATE,
        createPreRoomHandler(
            socket,
            SOCKET_EVENTS.ROOM_CREATE,
            roomCreateSchema,
            async (validated: RoomCreateInput) => {
                const { room, player }: { room: Room; player: Player } = await withTimeout(
                    roomService.createRoom(validated.roomId, socket.sessionId, validated.settings),
                    TIMEOUTS.SOCKET_HANDLER,
                    'room:create'
                );

                void socket.join(`room:${room.code}`);
                void socket.join(`player:${socket.sessionId}`);
                // Set roomCode immediately after joining socket rooms so that
                // any concurrent event handlers see consistent state between
                // socket.roomCode and Redis (the player is already persisted).
                socket.roomCode = room.code;

                // Host starts as spectator
                void socket.join(`spectators:${room.code}`);

                // Use fallback stats if getRoomStats fails to prevent room creation
                // from failing after the room is already persisted in Redis
                const roomStats: RoomStats = await playerService.getRoomStats(room.code).catch((err: Error) => {
                    logger.warn(`Failed to get room stats during create: ${err.message}`);
                    return computeFallbackStats([player]);
                });

                // Session auth secret: minted here, delivered only to this
                // socket, required by the handshake to re-adopt this session (N1)
                const sessionToken = await playerService.mintSessionAuthSecret(socket.sessionId);

                socket.emit(SOCKET_EVENTS.ROOM_CREATED, {
                    room: roomService.toPublicRoom(room),
                    player: playerService.toSelfPlayer(player),
                    sessionToken,
                    stats: roomStats,
                });

                logger.info(`Room created: ${room.code} by ${socket.sessionId}`);
            }
        )
    );

    /**
     * Join an existing room
     */
    socket.on(
        SOCKET_EVENTS.ROOM_JOIN,
        createPreRoomHandler(socket, SOCKET_EVENTS.ROOM_JOIN, roomJoinSchema, async (validated: RoomJoinInput) => {
            // Rate limiting for join attempts is handled by createPreRoomHandler
            // (room:join: 10/min). Failed attempts are additionally tracked by
            // trackFailedJoinAttempt for monitoring/metrics.

            let joinResult: {
                room: Room;
                players: Player[];
                game: GameState | null;
                player: Player;
                isReconnecting: boolean;
                previousRoom?: { code: string; newHostId: string | null; roomDeleted: boolean };
                seatConflict?: JoinRoomResult['seatConflict'];
            };
            try {
                joinResult = (await withTimeout(
                    roomService.joinRoom(validated.roomId, socket.sessionId, validated.nickname),
                    TIMEOUTS.JOIN_ROOM,
                    'room:join'
                )) as {
                    room: Room;
                    players: Player[];
                    game: GameState | null;
                    player: Player;
                    isReconnecting: boolean;
                    previousRoom?: { code: string; newHostId: string | null; roomDeleted: boolean };
                    seatConflict?: JoinRoomResult['seatConflict'];
                };
            } catch (error) {
                // Track failed attempt for rate limiting (prevents room enumeration).
                // trackFailedJoinAttempt throws RateLimitError once its own ceiling
                // is exceeded — let that propagate in place of the original error so
                // repeated probing is actually throttled, not just logged.
                if (
                    (error as { code?: string }).code === ERROR_CODES.ROOM_NOT_FOUND ||
                    (error as { code?: string }).code === ERROR_CODES.INVALID_INPUT
                ) {
                    await trackFailedJoinAttempt(socket);
                }
                throw error;
            }

            const { room, players, game, player, isReconnecting, previousRoom, seatConflict } = joinResult;

            // The session was pulled out of another room by joinRoom (R5): drop
            // its socket-room memberships there so it stops receiving that
            // room's broadcasts, and tell that room it left.
            if (previousRoom && previousRoom.code !== room.code) {
                void socket.leave(`room:${previousRoom.code}`);
                void socket.leave(`spectators:${previousRoom.code}`);
                if (!previousRoom.roomDeleted) {
                    await announceDeparture(io, previousRoom.code, socket.sessionId, previousRoom.newHostId);
                }
            }

            void socket.join(`room:${room.code}`);
            void socket.join(`player:${socket.sessionId}`);
            // Set roomCode immediately after joining socket rooms so that
            // any concurrent event handlers see consistent state between
            // socket.roomCode and Redis (the player is already persisted).
            socket.roomCode = room.code;

            const isSpectator = player.role === 'spectator' || !player.team;
            if (isSpectator) {
                void socket.join(`spectators:${room.code}`);
            }

            // Run stats fetch, token invalidation, and game state computation in parallel
            // to reduce total response time and avoid pushing past the client's timeout.
            // Overall timeout prevents a single slow Redis operation from blocking indefinitely.
            let statsUsedFallback = false;
            const [, roomStats, gameState] = (await withTimeout(
                Promise.all([
                    playerService.invalidateRoomReconnectToken(socket.sessionId).catch((err: Error) => {
                        logger.warn(`Failed to invalidate reconnection token during join: ${err.message}`);
                    }),
                    playerService.getRoomStats(room.code).catch((err: Error) => {
                        logger.warn(`Failed to get room stats during join: ${err.message}`);
                        statsUsedFallback = true;
                        return computeFallbackStats(players);
                    }),
                    Promise.resolve(game ? gameService.getGameStateForPlayer(game, player) : null),
                ]),
                TIMEOUTS.SOCKET_HANDLER,
                'room:join-parallel-ops'
            )) as [void, RoomStats, PlayerGameState | null];

            // Session auth secret: minted here, delivered only to this socket,
            // required by the handshake to re-adopt this session (N1)
            const sessionToken = await playerService.mintSessionAuthSecret(socket.sessionId);

            socket.emit(SOCKET_EVENTS.ROOM_JOINED, {
                room: roomService.toPublicRoom(room),
                players: playerService.toPublicPlayers(players),
                game: gameState,
                you: playerService.toSelfPlayer(player),
                sessionToken,
                stats: roomStats,
            });

            // Notify client if stats used fallback data so it can request resync
            if (statsUsedFallback) {
                socket.emit(SOCKET_EVENTS.ROOM_WARNING, {
                    code: 'STATS_STALE',
                    message: 'Room stats may be incomplete. Request a resync if data looks wrong.',
                });
            }

            await Promise.all([
                sendSpymasterViewIfNeeded(socket, player, game, room.code),
                sendTimerStatus(socket, room.code, 'join'),
            ]);

            if (isReconnecting) {
                socket.to(`room:${room.code}`).emit(SOCKET_EVENTS.ROOM_PLAYER_RECONNECTED, {
                    playerId: playerService.derivePlayerId(socket.sessionId),
                    nickname: player.nickname,
                    team: player.team,
                });
                if (seatConflict) {
                    announceReconnectSeatConflict(io, room.code, player, seatConflict);
                }
            } else {
                socket
                    .to(`room:${room.code}`)
                    .emit(SOCKET_EVENTS.ROOM_PLAYER_JOINED, { player: playerService.toPublicPlayer(player) });
            }

            logger.info(`Player ${validated.nickname} joined room ${room.code}`);
        })
    );

    /**
     * Leave the current room
     */
    socket.on(
        SOCKET_EVENTS.ROOM_LEAVE,
        createRoomHandler(socket, SOCKET_EVENTS.ROOM_LEAVE, null, async (ctx: RoomContext) => {
            // Invalidate reconnection token when explicitly leaving
            await playerService.invalidateRoomReconnectToken(ctx.sessionId);

            const leaveResult = await roomService.leaveRoom(ctx.roomCode, ctx.sessionId);
            const result: { newHostId?: string } | null = leaveResult
                ? { ...leaveResult, newHostId: leaveResult.newHostId ?? undefined }
                : null;

            // Leave all socket rooms for this room
            void socket.leave(`room:${ctx.roomCode}`);
            void socket.leave(`spectators:${ctx.roomCode}`);
            void socket.leave(`player:${ctx.sessionId}`);

            await announceDeparture(io, ctx.roomCode, ctx.sessionId, result?.newHostId ?? null);

            logger.info(`Player ${ctx.sessionId} left room ${ctx.roomCode}`);
            socket.roomCode = null;
        })
    );
}
