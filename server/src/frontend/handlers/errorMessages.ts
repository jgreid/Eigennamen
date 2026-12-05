import type { ServerErrorData } from '../multiplayerTypes.js';

/**
 * Map server error codes to user-friendly messages
 */
export function getErrorMessage(error: ServerErrorData): string {
    const code = error.code || '';
    const message = error.message || '';

    // Illegal-clue rejections arrive under the generic INVALID_INPUT code but
    // carry a specific server message (e.g. "Clue cannot match or derive from a
    // word on the board"). Surface a clear reason instead of the generic
    // INVALID_INPUT fallback below, which would otherwise swallow the "why".
    if (/clue/i.test(message) && /board/i.test(message)) {
        return 'That clue can’t match or relate to a word on the board — try another word';
    }

    // Common error code mappings with actionable recovery hints
    const errorMessages: Record<string, string> = {
        RATE_LIMITED: 'Too many requests \u2014 wait a few seconds and try again',
        NOT_YOUR_TURN: "It's not your team's turn \u2014 wait for the other team to finish",
        NOT_CLICKER: 'Only the Clicker can reveal cards \u2014 select the Clicker role first',
        NOT_SPYMASTER: 'Only spymasters can perform this action',
        GAME_NOT_STARTED: 'Wait for the host to start the game',
        GAME_PAUSED: 'The game is paused \u2014 wait for the host to resume',
        GAME_OVER: 'The game has ended \u2014 click New Game to play again',
        CARD_ALREADY_REVEALED: 'That card has already been revealed',
        NO_CLUE_GIVEN: 'Wait for a clue before revealing a card',
        TEAM_WOULD_BE_EMPTY: 'Cannot leave \u2014 your team needs at least one player',
        CANNOT_SWITCH_TEAM_DURING_TURN:
            "Cannot switch teams during your team's active turn \u2014 wait for the turn to end",
        CANNOT_CHANGE_ROLE_DURING_TURN:
            "Cannot change roles during your team's active turn \u2014 wait for the turn to end",
        SPYMASTER_CANNOT_CHANGE_TEAM: 'Spymasters cannot change teams during an active game',
        SPYMASTER_CANNOT_CHANGE_ROLE:
            "Spymasters can't switch roles during an active game — you've seen the whole board",
        MUST_JOIN_TEAM: 'Join a team first by clicking a team score, then select a role',
        ROLE_TAKEN: 'That role is already taken \u2014 try the other role or wait for it to open',
        SPECTATORS_NOT_ALLOWED:
            'This room isn\u2019t accepting spectators while a game is in progress \u2014 try again after the game ends',
        ROOM_NOT_FOUND: 'Room not found \u2014 it may have expired. Check the Room ID or create a new room',
        PLAYER_NOT_FOUND: 'Session expired \u2014 please refresh the page and rejoin',
        INVALID_INPUT: 'Invalid request \u2014 please check your input and try again',
        SERVER_ERROR: 'Server error \u2014 please try again in a moment',
        OBSERVER_CANNOT_JOIN_MIDGAME:
            'Observers can\u2019t join a team while a game is in progress \u2014 wait for it to end',
        OBSERVER_CHAT_LOCKED:
            'Observers can see the whole key, so room and team chat are paused for you until the game ends \u2014 spectator chat still works',
        RESERVED_NAME: 'That nickname is reserved \u2014 please choose another',
        SESSION_NOT_FOUND: 'Session not found \u2014 please refresh the page and rejoin',
        SESSION_VALIDATION_RATE_LIMITED: 'Too many connection attempts \u2014 wait a moment and try again',
        SESSION_EXPIRED: 'Session expired \u2014 please refresh the page and rejoin',
        ROOM_FULL: 'That room is full \u2014 try another room or wait for a seat to open',
        ROOM_ALREADY_EXISTS: 'A room with that ID already exists \u2014 pick a different Room ID or join it',
        GAME_IN_PROGRESS: 'A game is already in progress in this room',
        NOT_HOST: 'Only the host can do that',
        NOT_AUTHORIZED: 'You\u2019re not allowed to do that',
    };

    // Check for exact code match first
    if (errorMessages[code]) {
        return errorMessages[code];
    }

    // Check for partial matches in message
    if (message.toLowerCase().includes('rate limit')) {
        return errorMessages['RATE_LIMITED']!;
    }
    if (message.toLowerCase().includes('not your turn')) {
        return errorMessages['NOT_YOUR_TURN']!;
    }
    if (message.toLowerCase().includes('must join a team')) {
        return 'Join a team first by clicking a team score, then select a role';
    }
    if (message.toLowerCase().includes('already has a')) {
        return 'That role is already taken \u2014 try the other role or wait for it to open';
    }
    if (message.toLowerCase().includes('another player is becoming')) {
        return 'Someone else is selecting that role \u2014 wait a moment and try again';
    }

    // Return original message if no mapping found
    return message || 'Something went wrong \u2014 please try again';
}
