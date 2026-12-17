import { state, initCachedElements } from './state.js';
import { updateCharCounter } from './utils.js';
import { showErrorModal, showToast, closeError, closeModal, registerModalCloseHandler } from './ui.js';
import { loadNotificationPrefs, initNotificationPrefsUI } from './notifications.js';
import { setCardClickHandler, renderBoard } from './board.js';
import {
    confirmNewGame,
    newGame,
    closeConfirm,
    confirmEndTurn,
    closeEndTurnConfirm,
    endTurn,
    loadGameFromURL,
    closeGameOver,
    revealCard,
    abandonAndNewGame,
    forfeitAndNewGame,
    updateScoreboard,
    updateTurnIndicator,
} from './game.js';
import {
    updateRoleBanner,
    updateControls,
    setTeam,
    setSpymaster,
    setClicker,
    setSpymasterCurrent,
    setClickerCurrent,
    toggleObserver,
} from './roles.js';
import {
    openMultiplayer,
    closeMultiplayer,
    initMultiplayerModal,
    initPlayerListUI,
    initNicknameEditUI,
    confirmForfeit,
    closeForfeitConfirm,
    forfeitGame,
    pauseGame,
    resumeGame,
    closeKickConfirm,
    confirmKickPlayer,
} from './multiplayer.js';
import { requestJoinTeam, approvePendingJoin, denyPendingJoin } from './spectatorJoin.js';
import { openRecap, closeRecap, shareRecap, openRecapFullReplay } from './recap.js';
import {
    openGameHistory,
    closeGameHistory,
    setupHistoryEventDelegation,
    closeReplay,
    checkURLForReplayLoad,
    clearGameHistory,
} from './history.js';
import { isClientConnected } from './clientAccessor.js';
import {
    openSettings,
    closeSettings,
    openHelp,
    closeHelp,
    saveSettings,
    resetWords,
    initSettingsNav,
    loadLocalSettings,
    tryLoadWordlistFile,
    initSettingsListeners,
    loadSavedList,
    deleteSavedList,
    saveCurrentAsList,
} from './settings.js';
import { initI18n, onLanguageApplied, setLanguage } from './i18n.js';
import { initColorBlindMode, initKeyboardShortcuts } from './accessibility.js';
import {
    shouldShowSetupScreen,
    showSetupScreen,
    hideSetupScreen,
    initSetupScreen,
    handleSetupAction,
    hasSessionStarted,
    isRoomJoinURL,
} from './setupScreen.js';
import { logger } from './logger.js';
import { initClueUI } from './clueUI.js';
import { initBotsUI, addBotFromForm, removeBot } from './botsUI.js';
import { initGameLog } from './gameLog.js';
import { closeRoomReady, copyRoomReadyLink, shareRoomReadyLink, fillEmptySeatsWithBots } from './roomReady.js';

// Signal that the ES module loaded successfully
(window as Window & { __appModuleLoaded?: boolean }).__appModuleLoaded = true;

// Global error handlers — surface uncaught errors to the user instead of
// silently losing them in the console (C1 from audit)
window.addEventListener('error', (event: ErrorEvent) => {
    const message = event.message || 'An unexpected error occurred';
    logger.error('Uncaught error:', message, event.filename, event.lineno);
    showToast(message, 'error');
});

window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const message = reason instanceof Error ? reason.message : String(reason || 'Unhandled promise rejection');
    logger.error('Unhandled promise rejection:', message);
    showToast(message, 'error');
});

// Mobile background/foreground detection — when a mobile browser puts the
// page in the background (tab switch, home button, lock screen), WebSocket
// heartbeats stop and the server may consider the client dead.  On returning
// to foreground we check connectivity and request a full resync so the UI
// reflects changes that happened while backgrounded.
let lastVisibleTimestamp = Date.now();
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
        lastVisibleTimestamp = Date.now();
        return;
    }
    // Returned to foreground
    const elapsed = Date.now() - lastVisibleTimestamp;

    // Only act if we were away for >2 seconds (avoids spurious triggers)
    if (elapsed < 2000) return;

    if (!state.isMultiplayerMode || !isClientConnected()) return;

    // Request a full resync from the server to catch missed events
    try {
        EigennamenClient.requestResync();
    } catch {
        // Non-critical — Socket.io will reconnect automatically if needed
        logger.debug('Foreground resync request failed (socket may be reconnecting)');
    }
});

// Wire up the card click handler (board -> game callback injection)
setCardClickHandler(revealCard);

// Register all modal close handlers
registerModalCloseHandler('settings-modal', closeSettings);
registerModalCloseHandler('help-modal', closeHelp);
registerModalCloseHandler('room-ready-modal', closeRoomReady);
registerModalCloseHandler('confirm-modal', closeConfirm);
registerModalCloseHandler('confirm-end-turn-modal', closeEndTurnConfirm);
registerModalCloseHandler('game-over-modal', closeGameOver);
registerModalCloseHandler('error-modal', closeError);
registerModalCloseHandler('multiplayer-modal', closeMultiplayer);
registerModalCloseHandler('confirm-forfeit-modal', closeForfeitConfirm);
registerModalCloseHandler('confirm-kick-modal', closeKickConfirm);
// Dismissing the spectator approval prompt (Escape / overlay) denies the request.
registerModalCloseHandler('spectator-join-modal', denyPendingJoin);
registerModalCloseHandler('recap-modal', closeRecap);
registerModalCloseHandler('history-modal', () => closeModal('history-modal'));
registerModalCloseHandler('replay-modal', closeReplay);

// Centralized event handling using event delegation for better testability
// and to avoid inline onclick handlers (security best practice)
function setupEventListeners(): void {
    // Use event delegation on document body for button actions
    document.body.addEventListener('click', function (e: Event) {
        const target = (e.target as HTMLElement).closest('[data-action]') as HTMLElement | null;
        if (!target) return;

        const action = target.dataset.action;
        const team = target.dataset.team;

        switch (action) {
            // Main controls
            case 'confirm-new-game':
                confirmNewGame();
                break;
            case 'set-team':
                // Toggle: clicking your own team puts you in spectator mode
                if (team && state.playerTeam === team) {
                    if (state.isMultiplayerMode && isClientConnected()) {
                        setTeam(null);
                    } else {
                        state.spymasterTeam = null;
                        state.clickerTeam = null;
                        state.playerTeam = null;
                        updateRoleBanner();
                        updateControls();
                        renderBoard();
                    }
                } else {
                    setTeam(team ?? null);
                }
                break;
            case 'set-spymaster':
                setSpymaster(team || '');
                break;
            case 'set-spymaster-current':
                setSpymasterCurrent();
                break;
            case 'set-clicker':
                setClicker(team || '');
                break;
            case 'set-clicker-current':
                setClickerCurrent();
                break;
            case 'toggle-observer':
                toggleObserver();
                break;
            case 'open-settings':
                openSettings();
                break;
            case 'open-help':
                openHelp();
                break;
            // Room-ready panel (R88)
            case 'room-ready-copy':
                void copyRoomReadyLink();
                break;
            case 'room-ready-share':
                void shareRoomReadyLink();
                break;
            case 'room-ready-fill-bots':
                fillEmptySeatsWithBots();
                break;
            case 'room-ready-help':
                closeRoomReady();
                openHelp();
                break;
            case 'close-room-ready':
                closeRoomReady();
                break;
            case 'close-help':
                closeHelp();
                break;
            case 'open-history':
                openGameHistory();
                break;
            case 'confirm-end-turn':
                confirmEndTurn();
                break;
            // Settings modal
            case 'save-settings':
                saveSettings();
                break;
            case 'reset-words':
                resetWords();
                break;
            case 'load-word-list':
                loadSavedList();
                break;
            case 'delete-word-list':
                deleteSavedList();
                break;
            case 'save-word-list':
                saveCurrentAsList();
                break;
            case 'close-settings':
                closeSettings();
                break;

            // Confirm new game modal
            case 'confirm-yes-new-game':
                newGame();
                closeConfirm();
                break;
            case 'confirm-forfeit-red-new-game':
                forfeitAndNewGame('red');
                closeConfirm();
                break;
            case 'confirm-forfeit-blue-new-game':
                forfeitAndNewGame('blue');
                closeConfirm();
                break;
            case 'confirm-abandon-new-game':
                abandonAndNewGame();
                closeConfirm();
                break;
            case 'close-confirm':
                closeConfirm();
                break;

            // Confirm end turn modal
            case 'confirm-yes-end-turn':
                endTurn();
                closeEndTurnConfirm();
                break;
            case 'close-end-turn-confirm':
                closeEndTurnConfirm();
                break;

            // Confirm forfeit modal
            case 'confirm-forfeit':
                confirmForfeit();
                break;
            case 'confirm-forfeit-red':
                forfeitGame('red');
                closeForfeitConfirm();
                break;
            case 'confirm-forfeit-blue':
                forfeitGame('blue');
                closeForfeitConfirm();
                break;
            case 'close-forfeit-confirm':
                closeForfeitConfirm();
                break;

            // Pause / resume (host only)
            case 'pause-game':
                pauseGame();
                break;
            case 'resume-game':
                resumeGame();
                break;

            // Post-game recap (A2)
            case 'open-recap':
                void openRecap();
                break;
            case 'recap-share':
                shareRecap();
                break;
            case 'recap-full-replay':
                openRecapFullReplay();
                break;
            case 'close-recap':
                closeRecap();
                break;

            // Spectator join requests (F6)
            case 'spectator-request-red':
                requestJoinTeam('red');
                break;
            case 'spectator-request-blue':
                requestJoinTeam('blue');
                break;
            case 'spectator-approve-join':
                approvePendingJoin();
                break;
            case 'spectator-deny-join':
                denyPendingJoin();
                break;

            // Confirm kick modal
            case 'confirm-yes-kick':
                confirmKickPlayer();
                break;
            case 'close-kick-confirm':
                closeKickConfirm();
                break;

            // Game over modal
            case 'game-over-new-game':
                newGame();
                closeGameOver();
                break;
            case 'close-game-over':
                closeGameOver();
                break;

            // Error modal
            case 'refresh-page':
                location.reload();
                break;
            case 'close-error':
                closeError();
                break;

            // Multiplayer modal
            case 'open-multiplayer':
                openMultiplayer();
                break;
            case 'close-multiplayer':
                closeMultiplayer();
                break;
            case 'play-offline':
                closeMultiplayer();
                break;

            // Game history modal
            case 'clear-history':
                clearGameHistory();
                break;
            case 'close-history':
                closeGameHistory();
                break;
            case 'close-replay':
                closeReplay();
                break;

            // Bot management (host only)
            case 'add-bot':
                addBotFromForm();
                break;
            case 'remove-bot':
                removeBot(target.dataset.player ?? '');
                break;

            // Setup screen actions
            case 'setup-host':
            case 'setup-join':
            case 'setup-offline':
            case 'setup-back':
            case 'setup-join-submit':
            case 'setup-host-submit':
                handleSetupAction(action);
                break;
        }
    });

    // Character counter inputs - use event delegation on settings modal
    const settingsModal = document.getElementById('settings-modal');
    if (settingsModal) {
        settingsModal.addEventListener('input', function (e: Event) {
            const target = e.target as HTMLElement;
            if (target.dataset.counter && target.dataset.max) {
                updateCharCounter(target.id, target.dataset.counter, parseInt(target.dataset.max, 10));
            }
        });
    }
}

async function init(): Promise<void> {
    try {
        // Remove loading placeholder
        const loadingEl = document.getElementById('board-loading');
        if (loadingEl) loadingEl.remove();

        // Initialize cached DOM elements first
        initCachedElements();
        // Display app version in sidebar and setup screen
        const versionStr = `v${__APP_VERSION__}`;
        const versionEl = document.getElementById('sidebar-version');
        if (versionEl) versionEl.textContent = versionStr;
        const setupVersionEl = document.getElementById('setup-version');
        if (setupVersionEl) setupVersionEl.textContent = versionStr;
        // Set up centralized event listeners
        setupEventListeners();
        // Signal that the module's event listeners are active so the
        // fallback handler in app-fallback.js defers to us.
        (window as Window & { __appEventListenersReady?: boolean }).__appEventListenersReady = true;
        // Initialize settings navigation
        initSettingsNav();
        // Initialize multiplayer modal
        initMultiplayerModal();
        // Initialize player list UI (kick buttons)
        initPlayerListUI();
        // Initialize nickname edit UI
        initNicknameEditUI();
        // Initialize spymaster clue UX + host bot management UI
        initClueUI();
        initBotsUI();
        // Initialize the live game-log panel (clues + guesses)
        initGameLog();
        // Load notification preferences
        loadNotificationPrefs();
        initNotificationPrefsUI();
        // Set up event delegation for game history (prevents memory leaks)
        setupHistoryEventDelegation();
        // Initialize settings listeners (custom words textarea, radio buttons)
        initSettingsListeners();
        loadLocalSettings();
        await tryLoadWordlistFile();
        // A click on Local/Host/Join can start a game while the locale is still
        // loading (see the hasSessionStarted() note below), rendering the turn
        // indicator and scoreboard with raw keys; refresh them once translations
        // land, and on every later language switch.
        onLanguageApplied(() => {
            if (!hasSessionStarted()) return;
            updateScoreboard();
            updateTurnIndicator();
        });
        // Initialize i18n before loading game so t() calls in UI rendering work
        await initI18n();
        // Initialize setup screen listeners
        initSetupScreen();
        // If the user clicked a setup action before this module finished loading
        // (module scripts can execute late under a service worker / slow chunk
        // fetch), the non-module fallback only performed a visual toggle. Complete
        // the real action now — otherwise we'd re-show the setup screen and the
        // click (e.g. "Local") would appear to do nothing.
        const pendingWindow = window as Window & { __pendingSetupAction?: string };
        const pendingSetupAction = pendingWindow.__pendingSetupAction;
        pendingWindow.__pendingSetupAction = undefined;
        // hasSessionStarted() guard: the awaits above (i18n + wordlist) yield
        // control, so the user may have already clicked Local/Host/Join via the
        // module's own listeners and started a session. If so, don't touch the
        // setup screen — that would clobber the live board.
        if (!hasSessionStarted()) {
            if (pendingSetupAction) {
                handleSetupAction(pendingSetupAction);
            } else if (shouldShowSetupScreen()) {
                showSetupScreen();
            } else if (new URLSearchParams(window.location.search).has('replay')) {
                // A shared replay link (?replay=X&room=Y) is not a standalone game.
                // shouldShowSetupScreen() returns false for it (the room param), so
                // without this branch we'd fall through to loadGameFromURL() → with
                // no `game` seed → newGame(), spinning up a throwaway random board
                // underneath the replay modal. Keep the setup screen as a clean
                // backdrop; checkURLForReplayLoad() (below) opens the replay on top. (A9)
                showSetupScreen();
            } else if (isRoomJoinURL()) {
                // A shared invite link (?room=X). Starting a standalone game here
                // would rewrite the URL (url-state replaceState) before
                // checkURLForRoomJoin() reads it, dropping the visitor into a
                // throwaway local game instead of the Join dialog. Keep the setup
                // screen as the backdrop; the Join dialog opens on top.
                showSetupScreen();
            } else {
                // A game is encoded in the URL (standalone mode): dismiss the
                // setup screen — which is visible by default — and reveal the
                // app layout so the board isn't rendered underneath it.
                hideSetupScreen();
                const appLayout = document.getElementById('app-layout');
                if (appLayout) appLayout.hidden = false;
                loadGameFromURL();
            }
        }
        // Wire up language selector
        const langSelect = document.getElementById('language-select') as HTMLSelectElement | null;
        if (langSelect) {
            langSelect.value = state.language;
            langSelect.addEventListener('change', (e: Event) => {
                setLanguage((e.target as HTMLSelectElement).value);
            });
        }
        // Initialize accessibility features
        initColorBlindMode();
        initKeyboardShortcuts();
        // Check URL for shared replay link
        checkURLForReplayLoad();
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : 'Unknown error';
        logger.error('Initialization failed:', message, e);
        // Show error modal to inform user
        showErrorModal('Failed to load the game. This might be due to corrupted data or a browser issue.', message);
    }
}

// Use addEventListener instead of window.onload to avoid
// overwriting existing handlers and follow modern best practices
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    // DOM already loaded (e.g., script loaded asynchronously)
    init();
}
