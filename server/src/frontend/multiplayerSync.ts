import { state } from './state.js';
import { t } from './i18n.js';
import { renderBoard, detachResizeListener } from './board.js';
import { updateScoreboard, updateTurnIndicator, updateMatchScoreboard } from './game.js';
import { updateRoleBanner, updateControls, clearRoleChange } from './roles.js';
import { handleTimerStopped } from './timer.js';
import { setTabNotification } from './notifications.js';
import { stopRevealSweep } from './game/reveal.js';
import { logger } from './logger.js';
import {
    updateMpIndicator,
    updateForfeitButton,
    updateRoomSettingsNavVisibility,
    hideReconnectionOverlay,
    updateDuetUI,
    renderPauseState,
} from './multiplayerUI.js';
import { updateRecapButton } from './recap.js';
import { updateChatForRole } from './chat.js';
import {
    setPlayerRole,
    clearPlayerRole,
    resetGameState,
    validateTurn,
    validateWinner,
    validateGameMode,
    validateArrayLength,
} from './stateMutations.js';
import { batch } from './store/batch.js';
import { isPlayerTurn } from './store/selectors.js';
import { getClient, isClientConnected } from './clientAccessor.js';
import type { ServerPlayerData, ServerGameData, ReconnectionData, DOMListenerEntry } from './multiplayerTypes.js';

// List of multiplayer event names for cleanup
export const multiplayerEventNames: string[] = [
    'gameStarted',
    'cardRevealed',
    'clueGiven',
    'game:readyStatus',
    'turnEnded',
    'gameOver',
    'game:roundEnded',
    'game:matchOver',
    'playerJoined',
    'playerLeft',
    'playerDisconnected',
    'playerReconnected',
    'playerUpdated',
    'spymasterView',
    'timerStatus',
    'timerStarted',
    'timerStopped',
    'timerExpired',
    'roomResynced',
    'roomReconnected',
    'disconnected',
    'rejoining',
    'rejoined',
    'rejoinFailed',
    'error',
    'kicked',
    'playerKicked',
    'settingsUpdated',
    'hostChanged',
    'roomWarning',
    'historyResult',
    'replayData',
    'historyCleared',
    'statsUpdated',
    'chatMessage',
    'spectatorChatMessage',
    // Advisor-bot suggestions. Must be listed so cleanupMultiplayerListeners()
    // removes it on leave — otherwise the listener accumulates and duplicates
    // across every leave/join cycle.
    'botSuggestion',
    // Pause/resume (F1) and paused/resumed timer events, plus the spectator
    // join-request flow (F6), are (re)registered on every setupMultiplayerListeners()
    // but were omitted here — so each fired N× after a kick/failed-rejoin → rejoin
    // cycle (doubled pause toasts/announcements, a re-queued double-approvable
    // spectator join). Listed now, but cleanup also sweeps the client's actual
    // registered keys below so this list can no longer silently drift (N12).
    'gamePaused',
    'gameResumed',
    'timerPaused',
    'timerResumed',
    'timerTimeAdded',
    'spectatorJoinRequest',
    'spectatorJoinApproved',
    'spectatorJoinDenied',
];

// Track DOM listeners for cleanup to prevent memory leaks
export const domListenerCleanup: DOMListenerEntry[] = [];

/**
 * Remove all tracked DOM event listeners
 */
export function cleanupDOMListeners(): void {
    domListenerCleanup.forEach(({ element, event, handler, options }) => {
        try {
            element.removeEventListener(event, handler, options);
        } catch {
            // Element may have been removed from DOM
        }
    });
    domListenerCleanup.length = 0; // Clear array
}

export function cleanupMultiplayerListeners(): void {
    // Remove all multiplayer event listeners from EigennamenClient.
    const client = getClient();
    if (client) {
        // Drift-proof (N12): sweep the union of the documented list AND the
        // client's actually-registered event keys. A handler registered without
        // being added to multiplayerEventNames would otherwise accumulate and
        // fire N× across every leave/join cycle (the exact bug the seven
        // pause/timer/spectator events had). The client bus is multiplayer-only,
        // so removing every registered key is safe.
        const registered = client.listeners ? Object.keys(client.listeners) : [];
        const names = new Set<string>([...multiplayerEventNames, ...registered]);
        names.forEach((eventName) => {
            client.off(eventName);
        });
    }

    // Clean up any tracked DOM listeners
    cleanupDOMListeners();

    state.multiplayerListenersSetup = false;
}

/**
 * Sync local player state variables from server player data.
 * Routes through setPlayerRole() for atomic, validated updates.
 */
export function syncLocalPlayerState(player: ServerPlayerData): void {
    if (!player) return;
    setPlayerRole(player.role, player.team);
    // Sync host status too: a host transfer that happened while this client was
    // offline is reflected in the reconnect/resync `you` payload. Without this the
    // client's isHost stays stale (host controls hidden/shown incorrectly).
    if (typeof player.isHost === 'boolean') {
        state.isHost = player.isHost;
    }
    updateChatForRole();
}

/**
 * Reset all multiplayer-related state (team, role, clicker flags, game state).
 * Called on room change and disconnect to prevent stale data.
 */
export function resetMultiplayerState(): void {
    clearPlayerRole();
    state.isHost = false;
    state.resyncInProgress = false;
    state.boardInitialized = false;
    clearRoleChange();
    // Stop any running timer to prevent ghost ticks across room changes
    handleTimerStopped();
    // Cancel any pending reveal rAF to prevent orphaned DOM updates
    if (state.pendingRevealRAF !== null) {
        cancelAnimationFrame(state.pendingRevealRAF);
        state.pendingRevealRAF = null;
    }
    // Clear pending reveal timeouts to prevent memory leaks
    state.revealTimeouts.forEach((timeoutId) => clearTimeout(timeoutId));
    state.revealTimeouts.clear();
    state.revealingCards.clear();
    state.revealTimestamps.clear();
    state.isRevealingCard = false;
    // Clear animation tracking to prevent stale classes leaking to the next room
    state.lastRevealedIndex = -1;
    state.lastRevealedWasCorrect = false;
    state.pendingUIUpdate = false;
    state.multiplayerPlayers = [];
    // Clear advisor suggestions so stale badges don't render onto the next room's board.
    state.botSuggestions = [];
    state.botSuggestionAdvisor = null;
    state.pendingBotSuggestion = null;
    document.querySelectorAll('.card.revealing').forEach((c) => c.classList.remove('revealing'));
}

export function leaveMultiplayerMode(): void {
    // Clean up listeners
    cleanupMultiplayerListeners();

    // Stop periodic sweep of stale revealing cards
    stopRevealSweep();

    // NOTE: keyboard shortcuts are intentionally NOT removed here (N13). The
    // shortcut handler is global app UI (N/E/S/M/H/?), attached once at app init
    // and idempotent — not room-scoped. Removing it on leave meant every
    // `rejoinFailed`/`kicked` (which fires for ALL connected players on every
    // memory-mode deploy, per IMPROVEMENT_PLAN B5) left the shortcuts dead until
    // a full page reload, hitting keyboard-only and screen-reader users hardest.

    // Stop timer display
    handleTimerStopped();

    // Reset tab notification
    setTabNotification(false);

    // Hide reconnection overlay and forfeit button
    hideReconnectionOverlay();
    updateForfeitButton();

    // Leave room and disconnect
    if (isClientConnected()) {
        getClient()!.leaveRoom();
    }

    // Reset all multiplayer state (team, role, clicker flags, etc.)
    resetMultiplayerState();
    state.isMultiplayerMode = false;
    state.currentRoomId = null;

    // Reset stale game state to prevent old boards from persisting across rooms
    resetGameState();
    state.boardInitialized = false;
    // Standalone never refreshes the match scoreboard, so hide it now or the
    // last room's scores linger on the standalone board (R10).
    updateMatchScoreboard();

    // Clear replay state to prevent stale data leaking across rooms
    state.currentReplayData = null;
    state.currentReplayIndex = -1;
    state.replayPlaying = false;
    if (state.replayInterval) {
        clearInterval(state.replayInterval);
        state.replayInterval = null;
    }

    // Clean up resize listener to prevent accumulation across room switches
    detachResizeListener();

    // Clear room code from URL
    clearRoomCodeFromURL();

    // Update UI
    updateMpIndicator(null, []);
    // Hide room settings nav item
    updateRoomSettingsNavVisibility();
}

/**
 * Full game state sync from server (used when joining a room)
 */
export function syncGameStateFromServer(serverGame: ServerGameData): void {
    if (!serverGame) return;

    // Bounds validation: reject obviously corrupted server data
    const MAX_BOARD_SIZE = 100; // Generous upper bound (standard is 25)
    if (serverGame.words && Array.isArray(serverGame.words) && serverGame.words.length > MAX_BOARD_SIZE) {
        logger.error(`syncGameStateFromServer: rejected oversized words array (${serverGame.words.length})`);
        return;
    }

    // Batch all state mutations so subscribers see one coherent transition
    // instead of 20+ intermediate states.
    batch(() => {
        // Server sends arrays: words, types, revealed (not a board object)
        if (serverGame.words && Array.isArray(serverGame.words)) {
            const wordCount = serverGame.words.length;

            // Check if words have changed - if so, force full board re-render
            const wordsChanged =
                !state.gameState.words ||
                state.gameState.words.length !== wordCount ||
                state.gameState.words.some((w: string, i: number) => w !== serverGame.words![i]);

            if (wordsChanged) {
                // Force full board re-render when words change (new game started)
                state.boardInitialized = false;
                // Clear stale reveal tracking from previous game to prevent
                // blocking card clicks on indices that were pending in the old game
                state.revealTimeouts.forEach((timeoutId) => clearTimeout(timeoutId));
                state.revealTimeouts.clear();
                state.revealingCards.clear();
                state.revealTimestamps.clear();
                state.isRevealingCard = false;
                // Bump game generation so any in-flight rAFs from the previous
                // game detect staleness and skip their DOM updates.
                state.gameGeneration = (state.gameGeneration ?? 0) + 1;
                // Clear stale animation tracking to prevent wrong cards getting
                // success-reveal/just-revealed classes in the new board.
                state.lastRevealedIndex = -1;
                state.lastRevealedWasCorrect = false;
                state.pendingUIUpdate = false;
            }

            state.gameState.words = serverGame.words;

            // Validate parallel arrays match word count — reject mismatched arrays
            // to prevent undefined reads in revealCardFromServer() and renderBoard()
            const types = serverGame.types || [];
            const revealed = serverGame.revealed || [];
            if (types.length > 0 && !validateArrayLength('types', types, wordCount)) {
                state.gameState.types = new Array(wordCount).fill(null);
            } else {
                state.gameState.types = types;
            }
            if (revealed.length > 0 && !validateArrayLength('revealed', revealed, wordCount)) {
                state.gameState.revealed = new Array(wordCount).fill(false);
            } else {
                state.gameState.revealed = revealed;
            }

            // Use server-provided scores if available, with range validation
            if (
                typeof serverGame.redScore === 'number' &&
                serverGame.redScore >= 0 &&
                serverGame.redScore <= MAX_BOARD_SIZE
            ) {
                state.gameState.redScore = serverGame.redScore;
            }
            if (
                typeof serverGame.blueScore === 'number' &&
                serverGame.blueScore >= 0 &&
                serverGame.blueScore <= MAX_BOARD_SIZE
            ) {
                state.gameState.blueScore = serverGame.blueScore;
            }
            if (
                typeof serverGame.redTotal === 'number' &&
                serverGame.redTotal >= 0 &&
                serverGame.redTotal <= MAX_BOARD_SIZE
            ) {
                state.gameState.redTotal = serverGame.redTotal;
            }
            if (
                typeof serverGame.blueTotal === 'number' &&
                serverGame.blueTotal >= 0 &&
                serverGame.blueTotal <= MAX_BOARD_SIZE
            ) {
                state.gameState.blueTotal = serverGame.blueTotal;
            }
        }

        // Validate currentTurn is a known team
        if (serverGame.currentTurn) {
            state.gameState.currentTurn = validateTurn(serverGame.currentTurn, state.gameState.currentTurn);
        }

        // Sync game over state with validated winner
        if (serverGame.gameOver || serverGame.winner) {
            state.gameState.gameOver = true;
            state.gameState.winner = validateWinner(serverGame.winner);
        } else {
            state.gameState.gameOver = false;
            state.gameState.winner = null;
        }

        // Sync pause state (F1) — the server stamps `paused` on every player
        // game-state snapshot, so a client joining/reconnecting into a paused
        // game picks up the overlay instead of a silently frozen board.
        state.gamePaused = !!serverGame.paused;

        // Sync seed if available
        if (serverGame.seed) {
            state.gameState.seed = serverGame.seed;
        }

        // Capture the server-assigned game id (used to fetch the completed game's
        // replay for the post-game recap). The server sends it on every game
        // state; the client previously discarded it.
        if (serverGame.id) {
            state.gameState.id = serverGame.id;
        }

        // Sync clue state (explicitly handle null to clear old clue)
        if (serverGame.currentClue !== undefined) {
            state.gameState.currentClue = serverGame.currentClue || null;
        }

        // Sync guess tracking state
        if (typeof serverGame.guessesUsed === 'number') {
            state.gameState.guessesUsed = serverGame.guessesUsed;
        }
        if (typeof serverGame.guessesAllowed === 'number') {
            state.gameState.guessesAllowed = serverGame.guessesAllowed;
        }

        // Sync Duet mode fields
        if (serverGame.duetTypes) {
            state.gameState.duetTypes = serverGame.duetTypes;
        }
        if (typeof serverGame.timerTokens === 'number') {
            state.gameState.timerTokens = serverGame.timerTokens;
        }
        if (typeof serverGame.greenFound === 'number') {
            state.gameState.greenFound = serverGame.greenFound;
        }
        if (typeof serverGame.greenTotal === 'number') {
            state.gameState.greenTotal = serverGame.greenTotal;
        }
        if (serverGame.gameMode) {
            state.gameMode = validateGameMode(serverGame.gameMode);
        }

        // Sync Match mode fields
        if (Array.isArray(serverGame.cardScores)) {
            state.gameState.cardScores = serverGame.cardScores;
        }
        if (Array.isArray(serverGame.revealedBy)) {
            state.gameState.revealedBy = serverGame.revealedBy;
        }
        if (typeof serverGame.matchRound === 'number') {
            state.gameState.matchRound = serverGame.matchRound;
        }
        if (typeof serverGame.redMatchScore === 'number') {
            state.gameState.redMatchScore = serverGame.redMatchScore;
        }
        if (typeof serverGame.blueMatchScore === 'number') {
            state.gameState.blueMatchScore = serverGame.blueMatchScore;
        }
        if (Array.isArray(serverGame.roundHistory)) {
            state.gameState.roundHistory = serverGame.roundHistory;
        }
        if (typeof serverGame.matchOver === 'boolean') {
            state.gameState.matchOver = serverGame.matchOver;
        }
        if (serverGame.matchWinner !== undefined) {
            state.gameState.matchWinner = serverGame.matchWinner ?? null;
        }
    });

    // Update all UI components (after batch completes, state is consistent)
    try {
        renderBoard();
        updateScoreboard();
        updateTurnIndicator();
        updateControls();
        updateRoleBanner();
        updateForfeitButton();
        renderPauseState();
        updateRecapButton();
        updateDuetUI(serverGame);
        updateMatchScoreboard();
        // An observer's chat channel depends on whether the game is live (R83).
        updateChatForRole();
    } catch (err) {
        logger.error('UI update failed after game state sync:', err);
    }

    // Update tab notification based on current turn
    setTabNotification(isPlayerTurn());
}

/**
 * Parse room code from URL query parameters
 */
export function getRoomCodeFromURL(): string | null {
    const params = new URLSearchParams(window.location.search);
    return params.get('room') || params.get('join') || null;
}

/**
 * Update URL with room code after joining (for shareable links)
 */
export function updateURLWithRoomCode(roomCode: string): void {
    if (!roomCode) return;
    const url = new URL(window.location.href);
    url.searchParams.set('room', roomCode);
    // Remove standalone game parameters when in multiplayer
    url.searchParams.delete('game');
    url.searchParams.delete('r');
    url.searchParams.delete('t');
    url.searchParams.delete('w');
    window.history.replaceState({}, '', url.toString());
}

/**
 * Clear room code from URL when leaving multiplayer
 */
export function clearRoomCodeFromURL(): void {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    url.searchParams.delete('join');
    window.history.replaceState({}, '', url.toString());
}

/**
 * Detect significant state changes that occurred while the player was offline.
 * Compares server state with local state before syncing.
 * @param data - Reconnection data from server
 * @returns Array of change summary strings
 */
export function detectOfflineChanges(data: ReconnectionData): string[] {
    const changes: string[] = [];

    if (!data) return changes;

    const serverGame = data.game;
    const localGame = state.gameState;

    // Game started while offline
    if (
        serverGame &&
        serverGame.words &&
        serverGame.words.length > 0 &&
        (!localGame.words || localGame.words.length === 0)
    ) {
        changes.push(t('multiplayer.changeGameStarted'));
    }

    // Game ended while offline
    if (serverGame && serverGame.gameOver && !localGame.gameOver) {
        const winner = serverGame.winner;
        if (winner) {
            const teamName = winner === 'red' ? state.teamNames?.red || 'Red' : state.teamNames?.blue || 'Blue';
            changes.push(t('multiplayer.changeGameOverWon', { team: teamName }));
        } else {
            changes.push(t('multiplayer.changeGameOver'));
        }
    }

    // Turn changed while offline
    if (
        serverGame &&
        serverGame.currentTurn &&
        localGame.currentTurn &&
        serverGame.currentTurn !== localGame.currentTurn &&
        !serverGame.gameOver
    ) {
        const teamName =
            serverGame.currentTurn === 'red' ? state.teamNames?.red || 'Red' : state.teamNames?.blue || 'Blue';
        changes.push(t('multiplayer.changeNowTurn', { team: teamName }));
    }

    // Player count changed
    if (data.players && state.multiplayerPlayers.length > 0) {
        const diff = data.players.length - state.multiplayerPlayers.length;
        if (diff > 0) {
            changes.push(
                diff > 1
                    ? t('multiplayer.changePlayersJoined', { count: diff })
                    : t('multiplayer.changePlayerJoined', { count: diff })
            );
        } else if (diff < 0) {
            const n = Math.abs(diff);
            changes.push(
                n > 1
                    ? t('multiplayer.changePlayersLeft', { count: n })
                    : t('multiplayer.changePlayerLeft', { count: n })
            );
        }
    }

    return changes;
}
