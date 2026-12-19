/**
 * Room Event Handlers Tests
 *
 * Tests the client-side room event handler registration and behavior:
 * hostChanged, roomWarning, settingsUpdated, disconnected, kicked,
 * playerKicked, rejoinFailed, and reconnection flows.
 */

type ListenerMap = Record<string, ((...args: unknown[]) => void)[]>;

const mockListeners: ListenerMap = {};
const mockRequestResync = jest.fn().mockResolvedValue({});
const mockGetRoomCode = jest.fn((..._args: unknown[]) => 'TEST');
const mockUpdateSettings = jest.fn();

(globalThis as unknown as Record<string, unknown>).EigennamenClient = {
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (!mockListeners[event]) mockListeners[event] = [];
        mockListeners[event].push(handler);
    }),
    player: { playerId: 's1', sessionId: 'sess-1', nickname: 'Me', isHost: false, role: 'clicker', team: 'red' },
    getRoomCode: mockGetRoomCode,
    requestResync: mockRequestResync,
    updateSettings: mockUpdateSettings,
};

function emit(event: string, data: unknown): void {
    mockListeners[event]?.forEach((h) => h(data));
}

jest.mock('../../frontend/state', () => ({
    state: {
        isMultiplayerMode: true,
        isHost: false,
        resyncInProgress: false,
        multiplayerPlayers: [
            { playerId: 's1', nickname: 'Me', isHost: false },
            { playerId: 's2', nickname: 'Other', isHost: true },
        ],
        gameState: { gameOver: false },
        gameMode: 'classic',
        teamNames: { red: 'Red', blue: 'Blue' },
        currentRoomId: 'TEST',
        multiplayerListenersSetup: true,
        revealTimeouts: new Map(),
        revealingCards: new Map(),
        revealTimestamps: new Map(),
        isRevealingCard: false,
        spectatorCount: 0,
        roomStats: null,
        // reconnect/resync now clear a stale local countdown (N14), which reads
        // and mutates timerState — provide it so handleTimerStopped doesn't throw.
        timerState: {
            active: false,
            endTime: null,
            remainingSeconds: null,
            serverRemainingSeconds: null,
            countdownStartTime: null,
            intervalId: null,
        },
        cachedElements: {},
    },
}));

jest.mock('../../frontend/ui', () => ({
    showToast: jest.fn(),
    dismissToast: jest.fn(),
    openModal: jest.fn(),
    closeModal: jest.fn(),
}));

jest.mock('../../frontend/i18n', () => ({
    t: (key: string, params?: Record<string, unknown>) => {
        if (params?.name) return `${key}:${params.name}`;
        return key;
    },
}));

jest.mock('../../frontend/roles', () => ({
    updateRoleBanner: jest.fn(),
    updateControls: jest.fn(),
    revertAndClearRoleChange: jest.fn(),
}));

jest.mock('../../frontend/board', () => ({
    renderBoard: jest.fn(),
    flushPendingBotSuggestion: jest.fn(),
}));

jest.mock('../../frontend/game', () => ({
    updateScoreboard: jest.fn(),
    updateTurnIndicator: jest.fn(),
}));

jest.mock('../../frontend/logger', () => ({
    logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

jest.mock('../../frontend/multiplayerUI', () => ({
    updateMpIndicator: jest.fn(),
    updateForfeitButton: jest.fn(),
    updateRoomSettingsNavVisibility: jest.fn(),
    showReconnectionOverlay: jest.fn(),
    hideReconnectionOverlay: jest.fn(),
    syncGameModeUI: jest.fn(),
    syncTurnTimerUI: jest.fn(),
    updateSpectatorCount: jest.fn(),
    updateRoomStats: jest.fn(),
}));

jest.mock('../../frontend/multiplayerSync', () => ({
    syncGameStateFromServer: jest.fn(),
    syncLocalPlayerState: jest.fn(),
    leaveMultiplayerMode: jest.fn(),
    detectOfflineChanges: jest.fn(() => []),
    updateURLWithRoomCode: jest.fn(),
    domListenerCleanup: [],
}));

jest.mock('../../frontend/store/batch', () => ({
    batch: jest.fn((fn: () => void) => fn()),
}));

jest.mock('../../frontend/clientAccessor', () => ({
    getClient: () => ({
        player: { playerId: 's1', sessionId: 'sess-1', isHost: false },
    }),
}));

import type * as RoomReadyNs from '../../frontend/roomReady';
type RoomReadyModule = typeof RoomReadyNs;
import { state } from '../../frontend/state';
import { showToast } from '../../frontend/ui';
import {
    updateMpIndicator,
    updateForfeitButton,
    updateRoomSettingsNavVisibility,
    showReconnectionOverlay,
    hideReconnectionOverlay,
    syncGameModeUI,
    syncTurnTimerUI,
} from '../../frontend/multiplayerUI';
import { updateRoleBanner, updateControls, revertAndClearRoleChange } from '../../frontend/roles';
import { leaveMultiplayerMode, detectOfflineChanges } from '../../frontend/multiplayerSync';
import { renderBoard } from '../../frontend/board';
import { registerRoomHandlers } from '../../frontend/handlers/roomEventHandlers';

beforeEach(() => {
    jest.clearAllMocks();
    // Reset listeners
    Object.keys(mockListeners).forEach((key) => delete mockListeners[key]);

    // Reset state
    (state as unknown as Record<string, unknown>).isHost = false;
    (state as unknown as Record<string, unknown>).resyncInProgress = false;
    (state as unknown as Record<string, unknown>).isMultiplayerMode = true;
    (state as unknown as Record<string, unknown>).multiplayerPlayers = [
        { playerId: 's1', nickname: 'Me', isHost: false },
        { playerId: 's2', nickname: 'Other', isHost: true },
    ];

    (globalThis as unknown as Record<string, unknown>).EigennamenClient = {
        on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
            if (!mockListeners[event]) mockListeners[event] = [];
            mockListeners[event].push(handler);
        }),
        player: { playerId: 's1', sessionId: 'sess-1', nickname: 'Me', isHost: false },
        getRoomCode: mockGetRoomCode,
        requestResync: mockRequestResync,
        updateSettings: mockUpdateSettings,
    };

    document.body.innerHTML = '';

    registerRoomHandlers();
});

describe('hostChanged', () => {
    test('updates isHost when current player becomes host', () => {
        emit('hostChanged', { newHostPlayerId: 's1', newHostNickname: 'Me' });
        expect(state.isHost).toBe(true);
    });

    test('shows "you are host" toast when becoming host', () => {
        emit('hostChanged', { newHostPlayerId: 's1', newHostNickname: 'Me' });
        expect(showToast).toHaveBeenCalledWith('multiplayer.youAreHost', 'info');
    });

    test('shows new host name toast when another player becomes host', () => {
        emit('hostChanged', { newHostPlayerId: 's3', newHostNickname: 'NewHost' });
        expect(showToast).toHaveBeenCalledWith('multiplayer.newHost:NewHost', 'info');
    });

    test('updates UI elements on host change', () => {
        emit('hostChanged', { newHostPlayerId: 's1' });
        expect(updateRoomSettingsNavVisibility).toHaveBeenCalled();
        expect(updateRoleBanner).toHaveBeenCalled();
        expect(updateForfeitButton).toHaveBeenCalled();
    });

    test('updates player list host flags', () => {
        emit('hostChanged', { newHostPlayerId: 's1' });
        const players = state.multiplayerPlayers as Array<{ playerId: string; isHost: boolean }>;
        expect(players.find((p) => p.playerId === 's1')?.isHost).toBe(true);
        expect(players.find((p) => p.playerId === 's2')?.isHost).toBe(false);
    });

    test('skips processing during resync', () => {
        (state as unknown as Record<string, unknown>).resyncInProgress = true;
        emit('hostChanged', { newHostPlayerId: 's1' });
        expect(updateRoomSettingsNavVisibility).not.toHaveBeenCalled();
    });
});

describe('roomWarning', () => {
    test('triggers resync on STATS_STALE warning', () => {
        emit('roomWarning', { code: 'STATS_STALE' });
        expect(mockRequestResync).toHaveBeenCalled();
    });

    test('does not resync for other warning codes', () => {
        emit('roomWarning', { code: 'OTHER_WARNING' });
        expect(mockRequestResync).not.toHaveBeenCalled();
    });

    test('shows a toast on BOT_STALLED so a stuck bot forcing a turn end is actually visible', () => {
        emit('roomWarning', { code: 'BOT_STALLED', message: 'A bot on the red team got stuck', team: 'red' });
        expect(showToast).toHaveBeenCalledWith('multiplayer.botStalled', 'warning');
        expect(mockRequestResync).not.toHaveBeenCalled();
    });

    test('keeps one smart-bots-waking notice up and swaps it for an awake toast (R96)', () => {
        const { dismissToast } = jest.requireMock('../../frontend/ui');
        const notice = document.createElement('div');
        document.body.appendChild(notice);
        (showToast as jest.Mock).mockReturnValueOnce(notice);

        emit('roomWarning', { code: 'SMART_BOTS_WAKING', message: 'waking' });
        emit('roomWarning', { code: 'SMART_BOTS_WAKING', message: 'waking' });
        expect(showToast).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenCalledWith('multiplayer.smartBotsWaking', 'warning', expect.any(Number));

        emit('roomWarning', { code: 'SMART_BOTS_READY', message: 'awake' });
        expect(dismissToast).toHaveBeenCalledWith(notice);
        expect(showToast).toHaveBeenLastCalledWith('multiplayer.smartBotsReady', 'success');
        notice.remove();
    });

    test('shows a toast on BOT_SEAT_RECLAIMED so an evicted stand-in bot is explained', () => {
        emit('roomWarning', { code: 'BOT_SEAT_RECLAIMED', message: 'A bot was covering your seat', team: 'blue' });
        expect(showToast).toHaveBeenCalledWith('multiplayer.botSeatReclaimed', 'info');
        expect(mockRequestResync).not.toHaveBeenCalled();
    });

    test('shows a localized warning on SEAT_TAKEN_ON_RECONNECT (R4)', () => {
        emit('roomWarning', {
            code: 'SEAT_TAKEN_ON_RECONNECT',
            message: 'Ada reconnected, but Bea now holds their spymaster seat',
            team: 'red',
            nickname: 'Ada',
            role: 'spymaster',
            heldBy: 'Bea',
        });
        expect(showToast).toHaveBeenCalledWith('multiplayer.seatTakenOnReconnect:Ada', 'warning');
        expect(mockRequestResync).not.toHaveBeenCalled();
    });

    test('shows a localized toast on SERVER_SHUTDOWN so a deploy restart is explained (B5)', () => {
        emit('roomWarning', { code: 'SERVER_SHUTDOWN', message: 'The server is restarting for an update.' });
        expect(showToast).toHaveBeenCalledWith('multiplayer.serverShutdown', 'warning');
        expect(mockRequestResync).not.toHaveBeenCalled();
    });

    test('falls back to the server message for an unrecognized warning code', () => {
        emit('roomWarning', { code: 'FUTURE_CODE', message: 'Something the client does not know yet' });
        expect(showToast).toHaveBeenCalledWith('Something the client does not know yet', 'warning');
    });
});

describe('disconnected', () => {
    test('shows disconnection toast and reverts role change', () => {
        emit('disconnected', {});
        expect(revertAndClearRoleChange).toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('multiplayer.disconnectedFromServer', 'warning');
    });

    test('shows reconnection overlay when in multiplayer mode', () => {
        emit('disconnected', {});
        expect(showReconnectionOverlay).toHaveBeenCalled();
    });

    test('does not show overlay when not in multiplayer mode', () => {
        (state as unknown as Record<string, unknown>).isMultiplayerMode = false;
        emit('disconnected', {});
        expect(showReconnectionOverlay).not.toHaveBeenCalled();
    });
});

describe('kicked', () => {
    test('leaves multiplayer mode and shows toast with reason', () => {
        emit('kicked', { reason: 'Misbehaving' });
        expect(leaveMultiplayerMode).toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('Misbehaving', 'error', 5000);
    });

    test('shows default message when no reason', () => {
        emit('kicked', {});
        expect(showToast).toHaveBeenCalledWith('multiplayer.kicked', 'error', 5000);
    });
});

describe('playerKicked', () => {
    test('removes kicked player from list and updates UI', () => {
        emit('playerKicked', { playerId: 's2', nickname: 'Other' });
        const players = state.multiplayerPlayers as Array<{ playerId: string }>;
        expect(players.find((p) => p.playerId === 's2')).toBeUndefined();
        expect(updateMpIndicator).toHaveBeenCalled();
        expect(updateControls).toHaveBeenCalled();
        expect(renderBoard).toHaveBeenCalled();
    });

    test('skips during resync', () => {
        (state as unknown as Record<string, unknown>).resyncInProgress = true;
        emit('playerKicked', { playerId: 's2', nickname: 'Other' });
        expect(updateControls).not.toHaveBeenCalled();
    });
});

describe('settingsUpdated', () => {
    test('syncs game mode when provided', () => {
        emit('settingsUpdated', { settings: { gameMode: 'duet' } });
        expect(syncGameModeUI).toHaveBeenCalledWith('duet');
    });

    test('syncs turn timer', () => {
        emit('settingsUpdated', { settings: { turnTimer: 120 } });
        expect(syncTurnTimerUI).toHaveBeenCalledWith(120);
    });

    test('syncs turn timer as null when not provided', () => {
        emit('settingsUpdated', { settings: {} });
        expect(syncTurnTimerUI).toHaveBeenCalledWith(null);
    });

    test('does nothing when settings is missing', () => {
        emit('settingsUpdated', {});
        expect(syncGameModeUI).not.toHaveBeenCalled();
    });

    test('shows toast after settings update', () => {
        emit('settingsUpdated', { settings: { gameMode: 'match' } });
        expect(showToast).toHaveBeenCalledWith('multiplayer.settingsUpdated', 'info');
    });

    test('stays quiet while a just-created room opens its room-ready panel (R88)', () => {
        jest.requireActual<RoomReadyModule>('../../frontend/roomReady').quietRoomSetupToasts();
        emit('settingsUpdated', { settings: { gameMode: 'match' } });
        expect(showToast).not.toHaveBeenCalledWith('multiplayer.settingsUpdated', 'info');
    });
});

describe('rejoinFailed', () => {
    test('hides overlay and shows room not found toast', () => {
        emit('rejoinFailed', { error: { code: 'ROOM_NOT_FOUND' } });
        expect(hideReconnectionOverlay).toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('multiplayer.previousGameGone', 'warning');
    });

    test('shows generic toast for other errors', () => {
        emit('rejoinFailed', { error: { code: 'OTHER_ERROR' } });
        expect(showToast).toHaveBeenCalledWith('multiplayer.couldNotRejoin', 'warning');
    });

    test('calls leaveMultiplayerMode', () => {
        emit('rejoinFailed', {});
        expect(leaveMultiplayerMode).toHaveBeenCalled();
    });
});

describe('reconnection (rejoined/roomReconnected)', () => {
    test('hides overlay and updates UI on rejoined', () => {
        jest.mocked(detectOfflineChanges).mockReturnValue([]);
        emit('rejoined', { players: [], room: null, game: null });
        expect(hideReconnectionOverlay).toHaveBeenCalled();
        expect(updateControls).toHaveBeenCalled();
        expect(updateRoleBanner).toHaveBeenCalled();
        expect(updateForfeitButton).toHaveBeenCalled();
    });

    test('shows changes toast when offline changes detected', () => {
        jest.mocked(detectOfflineChanges).mockReturnValue(['Turn changed', 'Card revealed']);
        emit('rejoined', { players: [], room: null, game: null });
        expect(showToast).toHaveBeenCalledWith('multiplayer.reconnectedWithChanges', 'info', 6000);
    });

    test('shows simple reconnected toast when no changes', () => {
        jest.mocked(detectOfflineChanges).mockReturnValue([]);
        emit('roomReconnected', { players: [], room: null, game: null });
        expect(showToast).toHaveBeenCalledWith('multiplayer.reconnected', 'success');
    });
});

describe('rejoining', () => {
    test('shows reconnection overlay', () => {
        emit('rejoining', {});
        expect(showReconnectionOverlay).toHaveBeenCalled();
    });
});

describe('settingsUpdated with teamNames', () => {
    test('syncs team names into state and calls updateScoreboard', () => {
        const { updateScoreboard, updateTurnIndicator } = require('../../frontend/game');
        emit('settingsUpdated', {
            settings: {
                teamNames: { red: 'Fire', blue: 'Ice' },
            },
        });
        expect(state.teamNames.red).toBe('Fire');
        expect(state.teamNames.blue).toBe('Ice');
        expect(updateScoreboard).toHaveBeenCalled();
        expect(updateTurnIndicator).toHaveBeenCalled();
    });

    test('syncs only provided team names', () => {
        state.teamNames.red = 'Original';
        state.teamNames.blue = 'Original';
        emit('settingsUpdated', {
            settings: {
                teamNames: { red: 'NewRed' },
            },
        });
        expect(state.teamNames.red).toBe('NewRed');
        expect(state.teamNames.blue).toBe('Original');
    });
});

describe('roomResynced', () => {
    test('syncs game state when game data is provided', () => {
        const { syncGameStateFromServer } = require('../../frontend/multiplayerSync');
        const gameData = { currentTurn: 'blue', gameOver: false };
        emit('roomResynced', { players: [], room: null, game: gameData, you: null });
        expect(syncGameStateFromServer).toHaveBeenCalledWith(gameData);
    });

    test('clears reveal tracking state during resync', () => {
        state.revealingCards = new Map() as unknown as typeof state.revealingCards;
        state.revealTimeouts = new Map();
        state.revealTimestamps = new Map();
        state.isRevealingCard = true;

        // Set up Maps with entries
        state.revealingCards = new Set([1, 2]);
        state.revealTimeouts = new Map([[1, setTimeout(() => {}, 999) as unknown as ReturnType<typeof setTimeout>]]);
        state.revealTimestamps = new Map([[1, Date.now()]]);

        emit('roomResynced', { players: [], room: null, game: null });

        expect(state.revealingCards.size).toBe(0);
        expect(state.revealTimeouts.size).toBe(0);
        expect(state.revealTimestamps.size).toBe(0);
        expect(state.isRevealingCard).toBe(false);
    });

    test('syncs team names from room settings', () => {
        emit('roomResynced', {
            players: [],
            room: {
                settings: {
                    teamNames: { red: 'Magma', blue: 'Ocean' },
                },
            },
            game: null,
        });
        expect(state.teamNames.red).toBe('Magma');
        expect(state.teamNames.blue).toBe('Ocean');
    });

    test('calls updateControls and updateRoleBanner', () => {
        emit('roomResynced', { players: [], room: null, game: null });
        expect(updateControls).toHaveBeenCalled();
        expect(updateRoleBanner).toHaveBeenCalled();
    });
});
