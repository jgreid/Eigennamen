import type { Server } from 'socket.io';
import type { Player, Team, Role } from '../../types';
import type { GameSocket, RoomContext } from './types';

import * as playerService from '../../services/playerService';
import { derivePlayerId } from '../../services/player/publicId';
import { chatMessageSchema, spectatorChatSchema } from '../../validators/schemas';
import logger from '../../utils/logger';
import { SOCKET_EVENTS, ERROR_CODES } from '../../config/constants';
import { createRoomHandler } from '../contextHandler';
// Note: sanitizeHtml is NOT applied to broadcast data because the frontend
// renders all user-supplied content via textContent (inherently XSS-safe).
// Applying sanitizeHtml server-side would cause double-encoding (e.g., & → &amp;).
import { PlayerError } from '../../errors/GameError';
import { safeEmitToRoom, safeEmitToPlayer, safeEmitToGroup } from '../safeEmit';

/**
 * Chat message input
 */
interface ChatMessageInput {
    text: string;
    teamOnly?: boolean;
    spectatorOnly?: boolean;
}

/**
 * Spectator chat input
 */
interface SpectatorChatInput {
    message: string;
}

/**
 * Chat message structure
 */
interface ChatMessage {
    from: {
        playerId: string;
        nickname: string;
        team: Team | null;
        role: Role;
    };
    text: string;
    teamOnly?: boolean;
    spectatorOnly?: boolean;
    timestamp: number;
}

/**
 * Deliver to the spectator channel: the `spectators:` socket room plus any
 * observer who still has a team (isPlayerSpectator leaves those out of the
 * room). Observers talk here while a game is live (R83).
 */
async function emitToSpectatorChannel(io: Server, roomCode: string, event: string, message: unknown): Promise<void> {
    safeEmitToGroup(io, `spectators:${roomCode}`, event, message);
    const players: Player[] = await playerService.getPlayersInRoom(roomCode).catch(() => []);
    for (const p of players) {
        if (p.role === 'observer' && p.team) safeEmitToPlayer(io, p.sessionId, event, message);
    }
}

/** A game is in progress (started, not over). */
function isGameLive(ctx: RoomContext): boolean {
    return !!ctx.game && !ctx.game.gameOver;
}

function chatHandlers(io: Server, socket: GameSocket): void {
    /**
     * Send a chat message
     */
    socket.on(
        SOCKET_EVENTS.CHAT_MESSAGE,
        createRoomHandler(
            socket,
            SOCKET_EVENTS.CHAT_MESSAGE,
            chatMessageSchema,
            async (ctx: RoomContext, validated: ChatMessageInput) => {
                const message: ChatMessage = {
                    from: {
                        playerId: derivePlayerId(ctx.player.sessionId),
                        nickname: ctx.player.nickname,
                        team: ctx.player.team,
                        role: ctx.player.role,
                    },
                    text: validated.text,
                    teamOnly: validated.teamOnly,
                    spectatorOnly: validated.spectatorOnly || false,
                    timestamp: Date.now(),
                };

                // Validate spectatorOnly flag - only spectators can send spectator-only messages
                const isObserver = ctx.player.role === 'observer';
                if (validated.spectatorOnly && ctx.player.role !== 'spectator' && !isObserver) {
                    throw PlayerError.notAuthorized();
                }

                // R83: an observer sees the unmasked key, so while a game is live
                // they may only talk to the spectator channel (nobody there plays).
                // Room or team chat from them would hand clickers the answers.
                if (isObserver && !validated.spectatorOnly && isGameLive(ctx)) {
                    throw new PlayerError(
                        ERROR_CODES.OBSERVER_CHAT_LOCKED,
                        'Observers can only use spectator chat while a game is in progress'
                    );
                }

                // Spectator-only chat: use the spectators socket room instead of
                // fetching all players from Redis and iterating (O(n) -> O(1))
                if (validated.spectatorOnly) {
                    await emitToSpectatorChannel(io, ctx.roomCode, SOCKET_EVENTS.CHAT_MESSAGE, message);
                } else if (validated.teamOnly && ctx.player.team) {
                    const teammates: Player[] = await playerService.getTeamMembers(ctx.roomCode, ctx.player.team);
                    if (!teammates || !Array.isArray(teammates)) {
                        logger.warn(`No teammates found for ${ctx.player.team} team in room ${ctx.roomCode}`);
                        socket.emit(SOCKET_EVENTS.CHAT_MESSAGE, message);
                        return;
                    }

                    for (const teammate of teammates) {
                        safeEmitToPlayer(io, teammate.sessionId, SOCKET_EVENTS.CHAT_MESSAGE, message);
                    }
                } else {
                    safeEmitToRoom(io, ctx.roomCode, SOCKET_EVENTS.CHAT_MESSAGE, message);
                }
            }
        )
    );

    /**
     * Send a spectator-only chat message
     */
    socket.on(
        SOCKET_EVENTS.CHAT_SPECTATOR,
        createRoomHandler(
            socket,
            SOCKET_EVENTS.CHAT_SPECTATOR,
            spectatorChatSchema,
            async (ctx: RoomContext, validated: SpectatorChatInput) => {
                // Only allow spectators to send spectator-only messages
                if (ctx.player.role !== 'spectator' && ctx.player.role !== 'observer') {
                    throw PlayerError.notAuthorized();
                }

                const message = {
                    from: {
                        playerId: derivePlayerId(ctx.player.sessionId),
                        nickname: ctx.player.nickname,
                        team: ctx.player.team,
                        role: ctx.player.role,
                    },
                    text: validated.message,
                    timestamp: Date.now(),
                };

                await emitToSpectatorChannel(io, ctx.roomCode, SOCKET_EVENTS.CHAT_SPECTATOR_MESSAGE, message);
            }
        )
    );
}

export default chatHandlers;

// CommonJS interop — tests use require() which needs module.exports
module.exports = chatHandlers;
module.exports.default = chatHandlers;
