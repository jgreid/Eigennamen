/**
 * Game Setup Screen — "Quickstart" landing page.
 *
 * Shown on initial load. Displays a 5×5 board-like grid with
 * action cards for Host, Join, and Local. Clicking an action card
 * reveals a form to configure and start the game.
 */

import { state } from './state.js';
import { validateNickname, validateRoomCode } from './constants.js';
import { safeGetItem, safeSetItem } from './utils.js';
import { logger } from './logger.js';
import { setupMultiplayerListeners } from './multiplayerListeners.js';
import { onMultiplayerJoined } from './multiplayer.js';
import { getRoomCodeFromURL } from './multiplayerSync.js';
import { loadGameFromURL } from './game.js';
import { isClientConnected } from './clientAccessor.js';
import { t } from './i18n.js';
import { startSession } from './sessionStart.js';
import { createRoomWithCode } from './roomCode.js';
import type { JoinCreateResult } from './multiplayerTypes.js';

// The session flag (set once the user leaves the setup screen for a game/room;
// init() awaits i18n + wordlist loading, and without it init()'s tail would
// re-show the setup screen over a session started in that window) and the
// setup-screen → app-layout switch live in sessionStart.ts, so the multiplayer
// modal can use them too. Re-exported here for existing importers.
export { hasSessionStarted, hideSetupScreen } from './sessionStart.js';

/** Check whether the setup screen should be shown on load. */
export function shouldShowSetupScreen(): boolean {
    // Skip if there's a game encoded in the URL (standalone mode)
    const params = new URLSearchParams(window.location.search);
    if (params.has('game') || params.has('r') || params.has('t') || params.has('w')) {
        return false;
    }
    // Skip if there's a room code in the URL (direct join link)
    if (getRoomCodeFromURL()) {
        return false;
    }
    // Skip if there's a replay link
    if (params.has('replay')) {
        return false;
    }
    return true;
}

/**
 * True for a shared invite link: a room code in the URL, and no standalone game
 * or replay that would own the URL instead (those take precedence, matching
 * shouldShowSetupScreen's order).
 */
export function isRoomJoinURL(): boolean {
    const params = new URLSearchParams(window.location.search);
    if (params.has('game') || params.has('r') || params.has('t') || params.has('w') || params.has('replay')) {
        return false;
    }
    return getRoomCodeFromURL() !== null;
}

/** Show the setup screen and hide the app layout. */
export function showSetupScreen(): void {
    const setupScreen = document.getElementById('setup-screen');
    const appLayout = document.getElementById('app-layout');
    if (setupScreen) setupScreen.hidden = false;
    if (appLayout) appLayout.hidden = true;

    // Pre-fill nickname from storage
    const storedNickname = safeGetItem('eigennamen-nickname', '') ?? '';
    const joinNick = document.getElementById('setup-join-nickname') as HTMLInputElement | null;
    const hostNick = document.getElementById('setup-host-nickname') as HTMLInputElement | null;
    if (joinNick) joinNick.value = storedNickname;
    if (hostNick) hostNick.value = storedNickname;
}

/** Show the board grid and hide all forms. */
function showBoard(): void {
    const board = document.getElementById('setup-board');
    const joinForm = document.getElementById('setup-join-form');
    const hostForm = document.getElementById('setup-host-form');
    if (board) board.hidden = false;
    if (joinForm) joinForm.hidden = true;
    if (hostForm) hostForm.hidden = true;
    clearAllErrors();
}

/** Show the join form and hide the board grid. */
function showJoinForm(): void {
    const board = document.getElementById('setup-board');
    const joinForm = document.getElementById('setup-join-form');
    const hostForm = document.getElementById('setup-host-form');
    if (board) board.hidden = true;
    if (joinForm) joinForm.hidden = false;
    if (hostForm) hostForm.hidden = true;
    clearAllErrors();

    // Focus nickname input
    const nickInput = document.getElementById('setup-join-nickname') as HTMLInputElement | null;
    if (nickInput) setTimeout(() => nickInput.focus(), 50);
}

/** Show the host form and hide the board grid. */
function showHostForm(): void {
    const board = document.getElementById('setup-board');
    const joinForm = document.getElementById('setup-join-form');
    const hostForm = document.getElementById('setup-host-form');
    if (board) board.hidden = true;
    if (joinForm) joinForm.hidden = true;
    if (hostForm) hostForm.hidden = false;
    clearAllErrors();

    // Focus nickname input
    const nickInput = document.getElementById('setup-host-nickname') as HTMLInputElement | null;
    if (nickInput) setTimeout(() => nickInput.focus(), 50);
}

function clearAllErrors(): void {
    const errorIds = ['setup-join-nickname-error', 'setup-join-error', 'setup-host-nickname-error', 'setup-host-error'];
    for (const id of errorIds) {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    }
    const statusIds = ['setup-join-status', 'setup-host-status'];
    for (const id of statusIds) {
        const el = document.getElementById(id);
        if (el) {
            el.textContent = '';
            el.className = 'connection-status';
        }
    }
}

function setFieldError(fieldId: string, message: string): void {
    const el = document.getElementById(fieldId);
    if (!el) return;
    el.textContent = message;
    const formGroup = el.closest('.setup-form-group');
    if (formGroup) {
        formGroup.classList.toggle('error', !!message);
    }
}

function setStatus(elementId: string, message: string, type: string): void {
    const el = document.getElementById(elementId);
    if (!el) return;
    el.textContent = message;
    el.className = 'connection-status';
    if (type) el.classList.add(type);
}

/** Handle the join form submission. */
async function handleJoinSubmit(): Promise<void> {
    clearAllErrors();

    const nickEl = document.getElementById('setup-join-nickname') as HTMLInputElement | null;
    const roomEl = document.getElementById('setup-join-room-id') as HTMLInputElement | null;
    const btn = document.getElementById('setup-join-btn') as HTMLButtonElement | null;

    const nickname = nickEl?.value.trim() ?? '';
    const roomId = roomEl?.value.trim() ?? '';

    const nickResult = validateNickname(nickname);
    if (!nickResult.valid) {
        setFieldError('setup-join-nickname-error', nickResult.error ?? '');
        return;
    }

    const roomResult = validateRoomCode(roomId);
    if (!roomResult.valid) {
        setFieldError('setup-join-error', roomResult.error ?? '');
        return;
    }

    if (btn) {
        btn.disabled = true;
        btn.classList.add('loading');
    }

    try {
        setStatus('setup-join-status', t('multiplayer.connecting'), 'connecting');

        if (!EigennamenClient.isConnected()) {
            await EigennamenClient.connect();
        }

        setupMultiplayerListeners();

        setStatus('setup-join-status', t('multiplayer.joiningGame'), 'connecting');
        const normalizedRoomId = roomId.toLocaleLowerCase('en-US');
        const result: JoinCreateResult = await EigennamenClient.joinRoom(normalizedRoomId, nickname);

        safeSetItem('eigennamen-nickname', nickname);
        startSession();
        // onMultiplayerJoined owns the currentRoomId assignment now (H4).
        onMultiplayerJoined(result, false, normalizedRoomId);
    } catch (error: unknown) {
        const err = error as { code?: string; message?: string };
        logger.error('Setup join failed:', error);

        if (err.code === 'ROOM_NOT_FOUND') {
            setStatus('setup-join-status', t('multiplayer.roomNotFoundDetail', { roomId }), 'error');
        } else if (err.code === 'ROOM_FULL') {
            setStatus('setup-join-status', t('errors.roomFull'), 'error');
        } else if (err.message?.includes('connect')) {
            setStatus('setup-join-status', t('multiplayer.connectionFailedDetail'), 'error');
        } else {
            setStatus('setup-join-status', err.message || t('multiplayer.joinFailed'), 'error');
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.classList.remove('loading');
        }
    }
}

/** Handle the host form submission. */
async function handleHostSubmit(): Promise<void> {
    clearAllErrors();

    const nickEl = document.getElementById('setup-host-nickname') as HTMLInputElement | null;
    const roomEl = document.getElementById('setup-host-room-id') as HTMLInputElement | null;
    const redNameEl = document.getElementById('setup-red-name') as HTMLInputElement | null;
    const blueNameEl = document.getElementById('setup-blue-name') as HTMLInputElement | null;
    const gameModeEl = document.querySelector('input[name="setup-gameMode"]:checked') as HTMLInputElement | null;
    const timerToggleEl = document.getElementById('setup-turn-timer-toggle') as HTMLInputElement | null;
    const timerRangeEl = document.getElementById('setup-turn-timer-range') as HTMLInputElement | null;
    const btn = document.getElementById('setup-host-btn') as HTMLButtonElement | null;

    const nickname = nickEl?.value.trim() ?? '';
    const roomId = roomEl?.value.trim() ?? '';

    const nickResult = validateNickname(nickname);
    if (!nickResult.valid) {
        setFieldError('setup-host-nickname-error', nickResult.error ?? '');
        return;
    }

    // Blank means "generate a code for me" (R89); a typed name is validated as before.
    const roomResult = roomId ? validateRoomCode(roomId) : { valid: true, error: null };
    if (!roomResult.valid) {
        setFieldError('setup-host-error', roomResult.error ?? '');
        return;
    }

    // Collect host settings
    const redName = redNameEl?.value.trim() || 'Red';
    const blueName = blueNameEl?.value.trim() || 'Blue';
    const gameMode = gameModeEl?.value || 'match';
    const timerEnabled = timerToggleEl?.checked ?? false;
    const timerSeconds = timerEnabled ? parseInt(timerRangeEl?.value ?? '120', 10) : 0;

    if (btn) {
        btn.disabled = true;
        btn.classList.add('loading');
    }

    try {
        setStatus('setup-host-status', t('multiplayer.creatingGame'), 'connecting');

        if (!EigennamenClient.isConnected()) {
            await EigennamenClient.connect();
        }

        setupMultiplayerListeners();

        const { result, roomId: normalizedRoomId } = await createRoomWithCode(roomId, (code) =>
            EigennamenClient.createRoom({ roomId: code, nickname })
        );

        safeSetItem('eigennamen-nickname', nickname);
        // currentRoomId is assigned inside onMultiplayerJoined (below); updateSettings
        // reads the socket client's own room, not state.currentRoomId, so deferring
        // the assignment here is safe (H4).

        // Apply team names locally
        state.teamNames.red = redName;
        state.teamNames.blue = blueName;

        // Send settings to server
        if (isClientConnected()) {
            EigennamenClient.updateSettings({
                gameMode,
                // Server settings schema expects `turnTimer` (seconds); `timerSeconds`
                // was silently stripped, so the host's configured timer never applied.
                turnTimer: timerSeconds > 0 ? timerSeconds : null,
                teamNames: { red: redName, blue: blueName },
            });
        }

        startSession();
        onMultiplayerJoined(result, true, normalizedRoomId);
    } catch (error: unknown) {
        const err = error as { code?: string; message?: string };
        logger.error('Setup create failed:', error);

        if (err.code === 'ROOM_ALREADY_EXISTS') {
            setStatus('setup-host-status', t('multiplayer.roomAlreadyExists'), 'error');
        } else if (err.message?.includes('connect')) {
            setStatus('setup-host-status', t('multiplayer.connectionFailedDetail'), 'error');
        } else {
            setStatus('setup-host-status', err.message || t('multiplayer.createFailed'), 'error');
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.classList.remove('loading');
        }
    }
}

/** Handle going to solo/offline mode. */
function handleOffline(): void {
    startSession();
    loadGameFromURL();
}

/** Initialize setup screen event listeners. */
export function initSetupScreen(): void {
    // Timer toggle
    const timerToggle = document.getElementById('setup-turn-timer-toggle') as HTMLInputElement | null;
    const timerSlider = document.getElementById('setup-turn-timer-slider');
    if (timerToggle && timerSlider) {
        timerToggle.addEventListener('change', () => {
            timerSlider.hidden = !timerToggle.checked;
        });
    }

    // Timer range value display
    const timerRange = document.getElementById('setup-turn-timer-range') as HTMLInputElement | null;
    const timerValue = document.getElementById('setup-turn-timer-value');
    if (timerRange && timerValue) {
        timerRange.addEventListener('input', () => {
            timerValue.textContent = `${timerRange.value}s`;
        });
    }

    // Enter key submits forms
    const joinInputs = ['setup-join-nickname', 'setup-join-room-id'];
    for (const id of joinInputs) {
        const input = document.getElementById(id);
        if (input) {
            input.addEventListener('keypress', (e: KeyboardEvent) => {
                if (e.key === 'Enter') handleJoinSubmit();
            });
        }
    }

    const hostInputs = ['setup-host-nickname', 'setup-host-room-id'];
    for (const id of hostInputs) {
        const input = document.getElementById(id);
        if (input) {
            input.addEventListener('keypress', (e: KeyboardEvent) => {
                if (e.key === 'Enter') handleHostSubmit();
            });
        }
    }
}

/** Handle setup screen action buttons via event delegation. */
export function handleSetupAction(action: string): void {
    switch (action) {
        case 'setup-host':
            showHostForm();
            break;
        case 'setup-join':
            showJoinForm();
            break;
        case 'setup-offline':
            handleOffline();
            break;
        case 'setup-back':
            showBoard();
            break;
        case 'setup-join-submit':
            handleJoinSubmit();
            break;
        case 'setup-host-submit':
            handleHostSubmit();
            break;
    }
}
