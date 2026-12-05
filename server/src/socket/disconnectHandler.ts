import type { Server as SocketIOServer } from 'socket.io';
import type { Player, GameState, TimerCallback } from '../types';
import type { GameSocket } from './rateLimitHandler';
import type { TimerInfo } from './socketFunctionProvider';

import logger from '../utils/logger';
import { SOCKET_EVENTS, SESSION_SECURITY, ERROR_CODES } from '../config/constants';
import { safeEmitToRoom } from './safeEmit';
import { withTimeout, TIMEOUTS } from '../utils/timeout';
import { withLock } from '../utils/distributedLock';
import {
    TIMER_EXPIRE_LOCK_MS,
    TIMER_RESTART_LOCK_MS,
    TIMER_RESTART_BUDGET_MS,
    TIMER_EXPIRY_LOCK_RETRIES,
    HOST_TRANSFER_LOCK_MS,
    HOST_TRANSFER_LOCK_RETRIES,
} from '../utils/lockBudgets';
import * as gameService from '../services/gameService';
import * as roomService from '../services/roomService';
import * as playerService from '../services/playerService';
import { isRedisHealthy } from '../config/redis';

/**
 * Create the callback for timer expiration.
 *
 * The returned callback is invoked by the timer service when a turn timer
 * expires. It ends the current turn, broadcasts the result, and attempts
 * to restart the timer for the next turn using a distributed lock.
 *
 * @param emitToRoom - Function to emit events to a room
 * @param startTurnTimer - Function to start a turn timer
 */
function createTimerExpireCallback(
    emitToRoom: (roomCode: string, event: string, data: unknown) => void,
    startTurnTimer: (roomCode: string, durationSeconds: number) => Promise<TimerInfo>
): TimerCallback {
    return async (roomCode: string): Promise<void> => {
        try {
            // Use distributed lock to prevent race conditions when
            // multiple instances fire timer expiration for the same room.
            // Without this lock, concurrent endTurn calls could double-flip the turn.
            let result: { currentTurn: string; previousTurn: string } | null = null;
            try {
                result = await withLock(
                    `timer-expire:${roomCode}`,
                    async () => {
                        // Check if game is still active before ending turn (prevents race condition)
                        const game: GameState | null = await gameService.getGame(roomCode);
                        if (!game) {
                            logger.debug(`Timer expired for room ${roomCode} but no game found`);
                            return null;
                        }
                        if (game.gameOver) {
                            logger.debug(`Timer expired for room ${roomCode} but game already over`);
                            return null;
                        }

                        // Pass the turn we observed as the expected team. If a reveal
                        // or manual endTurn already advanced the turn between this read
                        // and endTurn acquiring the reveal lock, endTurn.lua no-ops
                        // (NOT_YOUR_TURN) instead of double-flipping and skipping a turn.
                        try {
                            return await gameService.endTurn(roomCode, 'Timer', game.currentTurn);
                        } catch (endTurnErr) {
                            const code = (endTurnErr as { code?: string }).code;
                            // GAME_PAUSED: the game was paused between arming and
                            // expiry — the paused game keeps its turn; game:resume
                            // restarts the timer (R12).
                            if (
                                code === ERROR_CODES.NOT_YOUR_TURN ||
                                code === ERROR_CODES.GAME_OVER ||
                                code === ERROR_CODES.GAME_PAUSED
                            ) {
                                logger.debug(
                                    `Timer expiry for room ${roomCode} is stale (turn already advanced); skipping`
                                );
                                return null;
                            }
                            throw endTurnErr;
                        }
                    },
                    // Budget the lock for the slowest realistic inner work: getGame
                    // plus endTurn's full outer budget (acquiring AND holding the
                    // reveal lock). Undersized, a slow endTurn would abort/release
                    // this lock while it committed the turn flip in the background
                    // with NO broadcast and no timer restart (clients stuck on the
                    // wrong turn). B2 / P0-3; derived from lockBudgets since R17c.
                    { lockTimeout: TIMER_EXPIRE_LOCK_MS, maxRetries: TIMER_EXPIRY_LOCK_RETRIES }
                );
            } catch (lockError) {
                // If lock acquisition fails, another instance is handling this expiration
                logger.info(
                    `Timer expiration lock not acquired for room ${roomCode}, skipping: ${(lockError as Error).message}`
                );
                return;
            }

            if (!result) {
                return;
            }

            emitToRoom(roomCode, SOCKET_EVENTS.GAME_TURN_ENDED, {
                currentTurn: result.currentTurn,
                previousTurn: result.previousTurn,
                reason: 'timerExpired',
            });
            emitToRoom(roomCode, SOCKET_EVENTS.TIMER_EXPIRED, { roomCode });

            // Restart timer for the new turn (if timer is configured and game not over)
            // Use distributed lock to prevent duplicate restarts when multiple
            // timer expirations queue setImmediate callbacks.
            // Wrapped in withTimeout to prevent indefinite hangs if Redis/lock ops stall.
            setImmediate(() => {
                withTimeout(
                    (async () => {
                        // Check Redis availability before attempting lock
                        const redisHealthy = await isRedisHealthy();
                        if (!redisHealthy) {
                            logger.warn(`Timer restart skipped for room ${roomCode}: Redis not healthy`);
                            return;
                        }

                        await withLock(
                            `timer-restart:${roomCode}`,
                            async () => {
                                const room = await roomService.getRoom(roomCode);
                                const currentGame: GameState | null = await gameService.getGame(roomCode);

                                if (!room) {
                                    logger.warn(`Timer restart skipped for room ${roomCode}: room not found`);
                                    return;
                                }
                                if (!room.settings || !room.settings.turnTimer) {
                                    logger.debug(`Timer restart skipped for room ${roomCode}: timer not configured`);
                                    return;
                                }
                                if (!currentGame) {
                                    logger.warn(`Timer restart skipped for room ${roomCode}: game not found`);
                                    return;
                                }
                                if (currentGame.gameOver) {
                                    logger.debug(
                                        `Timer restart skipped for room ${roomCode}: game over (winner: ${currentGame.winner})`
                                    );
                                    return;
                                }

                                await startTurnTimer(roomCode, room.settings.turnTimer);
                                logger.debug(
                                    `Timer restarted for room ${roomCode}, new turn: ${currentGame.currentTurn}`
                                );
                            },
                            // getRoom + getGame + startTurnTimer (which waits for and
                            // holds the timer: lock) — R17c.
                            { lockTimeout: TIMER_RESTART_LOCK_MS, maxRetries: TIMER_EXPIRY_LOCK_RETRIES }
                        );
                    })(),
                    TIMER_RESTART_BUDGET_MS,
                    `timer-restart-${roomCode}`
                ).catch((err) => {
                    // Lock contention, timeout, or Redis failure — non-critical
                    logger.warn(`Timer restart skipped for room ${roomCode}: ${(err as Error).message}`);
                });
            });
        } catch (error) {
            logger.error(`Timer expiry error for room ${roomCode}:`, error);
        }
    };
}

/**
 * Handle player disconnection with room notification.
 * Uses distributed locks to prevent race conditions during host transfer.
 *
 * Generates reconnection token for secure reconnection.
 *
 * @param ioInstance - Socket.io server instance
 * @param socket - The disconnecting socket
 * @param reason - Disconnect reason string
 * @param abortSignal - Optional AbortSignal to cancel non-critical work after timeout
 */
async function handleDisconnect(
    ioInstance: SocketIOServer,
    socket: GameSocket,
    reason: string,
    abortSignal?: AbortSignal
): Promise<void> {
    try {
        const player: Player | null = await withTimeout(
            playerService.getPlayer(socket.sessionId),
            TIMEOUTS.REDIS_OPERATION,
            `disconnect-getPlayer-${socket.sessionId}`
        );

        if (!player) {
            return;
        }

        // Zombie-socket guard: if a newer socket already owns this session (the
        // player reconnected on a fresh socket while this old one lingered until
        // its ping-timeout), this disconnect is stale. Acting on it would mark an
        // actively-connected player disconnected, transfer host away from them,
        // and eventually schedule their removal. Skip entirely — the mapping only
        // points elsewhere when a live newer socket has taken over. If the mapping
        // is absent (expired), fall through and handle the disconnect normally.
        const currentSocketId = await withTimeout(
            playerService.getSocketId(socket.sessionId),
            TIMEOUTS.REDIS_OPERATION,
            `disconnect-getSocketId-${socket.sessionId}`
        );
        if (currentSocketId && currentSocketId !== socket.id) {
            logger.info(
                `Ignoring stale disconnect for session ${socket.sessionId}: socket ${socket.id} superseded by ${currentSocketId}`
            );
            return;
        }

        const roomCode = player.roomCode;

        // Generate reconnection token before marking as disconnected
        let reconnectionToken: string | null = null;
        try {
            reconnectionToken = await withTimeout(
                playerService.generateReconnectionToken(socket.sessionId),
                TIMEOUTS.REDIS_OPERATION,
                `disconnect-genToken-${socket.sessionId}`
            );
        } catch (tokenError) {
            logger.warn(
                `Failed to generate reconnection token for ${socket.sessionId}:`,
                (tokenError as Error).message
            );
        }

        // Update player's connected status. Pass socket.id so the lock-protected
        // write can re-verify (right before writing, not just here) that no newer
        // socket has since taken over this session — see the race note in
        // services/player/cleanup.ts's handleDisconnect (docs/HARDENING_PLAN.md P0-4).
        // A null return means the disconnect was stale (superseded by a fresher
        // reconnect); the rest of this handler's side effects — announcing the
        // player as disconnected, transferring host away from them — would be
        // just as wrong in that case, so bail out here too.
        const disconnectResult = await withTimeout(
            playerService.handleDisconnect(socket.sessionId, socket.id),
            // handleDisconnect is composite work — a player-mutation lock
            // (getSocketId + updatePlayer) plus a scheduled-cleanup zAdd — not a
            // single Redis call, so bound it at the composite SOCKET_HANDLER budget
            // rather than a single REDIS_OPERATION that its own inner ops can each
            // consume in full. B2.
            TIMEOUTS.SOCKET_HANDLER,
            `disconnect-handleDisconnect-${socket.sessionId}`
        );

        if (!disconnectResult) {
            logger.info(
                `Skipping remaining disconnect side effects for session ${socket.sessionId}: superseded by a newer reconnect`
            );
            return;
        }

        // Check if we've been aborted (timed out) — skip remaining non-critical work
        if (abortSignal?.aborted) {
            logger.warn(`Disconnect handler aborted after critical work for socket ${socket.id}`);
            return;
        }

        // Notify other players in the room
        if (roomCode) {
            // Get updated player list to ensure clients have consistent state
            const updatedPlayers: Player[] = await withTimeout(
                playerService.getPlayersInRoom(roomCode),
                TIMEOUTS.REDIS_OPERATION,
                `disconnect-getPlayers-${roomCode}`
            );

            // Calculate reconnection deadline for frontend display
            const reconnectionDeadline = Date.now() + SESSION_SECURITY.RECONNECTION_TOKEN_TTL_SECONDS * 1000;

            // Do NOT broadcast reconnection token to the room!
            // The token is stored server-side only and validated during reconnection handshake.
            // The disconnecting player should proactively request their reconnection token via
            // 'room:getReconnectionToken' event BEFORE they disconnect (e.g., on 'beforeunload').
            safeEmitToRoom(ioInstance, roomCode, SOCKET_EVENTS.PLAYER_DISCONNECTED, {
                playerId: playerService.derivePlayerId(socket.sessionId),
                nickname: player.nickname,
                team: player.team,
                reason: reason,
                timestamp: Date.now(),
                // Include updated player list for state consistency (peer PII stripped, N2)
                players: playerService.toPublicPlayers(updatedPlayers),
                // Indicate player may reconnect and when the window closes
                // Token is NOT broadcast - stored server-side only for security
                reconnecting: !!reconnectionToken,
                reconnectionDeadline: reconnectionToken ? reconnectionDeadline : null,
            });

            // Broadcast updated stats so clients reflect the disconnection
            const roomStats = await withTimeout(
                playerService.getRoomStats(roomCode, updatedPlayers),
                TIMEOUTS.REDIS_OPERATION,
                `disconnect-getRoomStats-${roomCode}`
            );
            safeEmitToRoom(ioInstance, roomCode, SOCKET_EVENTS.ROOM_STATS_UPDATED, { stats: roomStats });

            // Check abort before expensive host transfer
            if (abortSignal?.aborted) {
                logger.warn(`Disconnect handler aborted before host transfer for socket ${socket.id}`);
                return;
            }

            // Check if disconnected player was host - use distributed lock
            if (player.isHost) {
                try {
                    await withLock(
                        `host-transfer:${roomCode}`,
                        async () => {
                            // Re-check if the disconnected host has reconnected
                            // This prevents transferring host to someone else when the original host
                            // successfully reconnected within the grace period
                            const currentHostPlayer: Player | null = await playerService.getPlayer(socket.sessionId);
                            if (currentHostPlayer && currentHostPlayer.connected) {
                                logger.info(
                                    `Host ${socket.sessionId} reconnected before transfer, skipping host transfer for room ${roomCode}`
                                );
                                return;
                            }

                            const players: Player[] | null = await playerService.getPlayersInRoom(roomCode);
                            if (!players || !Array.isArray(players)) {
                                logger.warn(
                                    `Unable to fetch players for host transfer in room ${roomCode}, room may be left without host`
                                );
                                return;
                            }

                            // Exclude bots as host candidates: a bot cannot start
                            // games or manage the room, so handing it host locks
                            // every host-only function. Prefer a human; only fall
                            // back to bots if no human remains connected. Shared
                            // selection helper keeps this in lockstep with the
                            // explicit-leave path (N3).
                            const connectedPlayers = players.filter(
                                (p: Player) => p.connected && p.sessionId !== socket.sessionId
                            );
                            const newHost = roomService.selectHostSuccessor(connectedPlayers);

                            if (newHost) {
                                // Use atomic host transfer to prevent race conditions
                                // This atomically updates old host, new host, and room in a single Lua script
                                const transferResult = await playerService.atomicHostTransfer(
                                    socket.sessionId,
                                    newHost.sessionId,
                                    roomCode
                                );

                                if (transferResult.success) {
                                    safeEmitToRoom(ioInstance, roomCode, SOCKET_EVENTS.ROOM_HOST_CHANGED, {
                                        newHostPlayerId: playerService.derivePlayerId(newHost.sessionId),
                                        newHostNickname: newHost.nickname,
                                        reason: 'previousHostDisconnected',
                                    });
                                } else {
                                    logger.error(`Atomic host transfer failed: ${transferResult.reason}`, { roomCode });
                                }
                            }
                        },
                        // getPlayer + getPlayersInRoom (up to three calls) +
                        // atomicHostTransfer. Undersized, a slow Redis could
                        // abort/release the lock while atomicHostTransfer committed a
                        // host change in the background with no room:hostChanged
                        // broadcast. B2; derived from lockBudgets since R17c.
                        // (LOCKS.HOST_TRANSFER still bounds the single-op manual locks
                        // in services/room/membership.ts, which is correct there.)
                        { lockTimeout: HOST_TRANSFER_LOCK_MS, maxRetries: HOST_TRANSFER_LOCK_RETRIES }
                    );
                } catch (hostTransferError) {
                    // If lock acquisition fails, another instance is handling this transfer
                    logger.info(
                        `Host transfer lock not acquired for room ${roomCode}: ${(hostTransferError as Error).message}`
                    );
                }
            }
        }
    } catch (error) {
        logger.error('Error handling disconnect:', error);
    }
}

export { handleDisconnect, createTimerExpireCallback };
