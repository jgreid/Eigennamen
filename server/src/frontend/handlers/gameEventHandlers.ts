import { isRoomSetupQuiet } from '../roomReady.js';
import { state } from '../state.js';
import { showToast, announceToScreenReader, closeModal } from '../ui.js';
import { t } from '../i18n.js';
import { renderBoard, renderBotSuggestions, clearBotSuggestions } from '../board.js';
import {
    revealCardFromServer,
    showGameOver,
    closeGameOver,
    updateTurnIndicator,
    updateMatchScoreboard,
} from '../game.js';
import { updateRoleBanner, updateControls } from '../roles.js';
import { updateClueUI } from '../clueUI.js';
import { playNotificationSound, setTabNotification, checkAndNotifyTurn } from '../notifications.js';
import { updateDuetUI, updateDuetInfoBar, updateForfeitButton, renderPauseState } from '../multiplayerUI.js';
import { syncGameStateFromServer } from '../multiplayerSync.js';
import { logClue, clearGameLog } from '../gameLog.js';
import { updateRecapButton } from '../recap.js';
import { updateChatForRole } from '../chat.js';
import type {
    GameStartedData,
    CardRevealedData,
    ClueGivenData,
    TurnEndedData,
    GameOverData,
    SpymasterViewData,
    RoundEndedData,
    MatchOverData,
    ReadyStatusData,
    BotSuggestionData,
    GamePausedData,
    GameResumedData,
} from '../multiplayerTypes.js';

export function registerGameHandlers(): void {
    EigennamenClient.on('gameStarted', (data: GameStartedData) => {
        // Close any stale game-over modal — after forfeit/abandon + new game,
        // the gameOver event opens this modal before the new game starts.
        // Without this, the modal covers the new game and forces the user
        // to interact through its "New Game" button (bypassing confirmNewGame).
        closeGameOver();

        // Clear loading state on all new game buttons (sidebar + game over modal)
        const newGameBtns = document.querySelectorAll('.btn-new-game') as NodeListOf<HTMLButtonElement>;
        newGameBtns.forEach((btn) => {
            btn.disabled = false;
            btn.classList.remove('loading');
        });
        // Clear debounce so the button is immediately usable
        state.newGameDebounce = false;

        // Start the game log fresh for the new game
        clearGameLog();

        // Full sync game state from server for new games
        if (data.game) {
            // Clear stale reveal tracking from previous game before syncing new state.
            // Without this, cards that were pending reveal in the old game would block
            // clicks on the same indices in the new game.
            state.revealTimeouts.forEach((timeoutId) => clearTimeout(timeoutId));
            state.revealTimeouts.clear();
            state.revealingCards.clear();
            state.revealTimestamps.clear();
            state.isRevealingCard = false;

            // Cancel any pending reveal rAF from the old game to prevent orphaned
            // callbacks from adding 'revealed' classes to the new game's board.
            if (state.pendingRevealRAF !== null) {
                cancelAnimationFrame(state.pendingRevealRAF);
                state.pendingRevealRAF = null;
            }
            // Bump the game generation so any rAFs that were already dispatched
            // (and thus uncancellable) will detect the stale generation and skip.
            state.gameGeneration = (state.gameGeneration ?? 0) + 1;

            // Clear stale animation tracking from the previous game so that
            // updateBoardIncremental doesn't apply success-reveal/just-revealed
            // classes to wrong cards in the new game's board.
            state.lastRevealedIndex = -1;
            state.lastRevealedWasCorrect = false;
            state.pendingUIUpdate = false;

            syncGameStateFromServer(data.game);
            state.gameMode = data.gameMode || 'match';
            updateDuetUI(data.game);
            updateForfeitButton();
            updateRecapButton();
            updateClueUI();
            if (data.isNextRound) {
                const round = data.game?.matchRound ?? 2;
                showToast(t('game.roundStarted', { round: String(round) }), 'success', 5000);
            } else {
                const modeKeys: Record<string, string> = {
                    duet: 'game.duetStarted',
                    match: 'game.matchStarted',
                    classic: 'game.classicStarted',
                };
                const key = modeKeys[data.gameMode || 'match'] || 'game.classicStarted';
                if (!isRoomSetupQuiet()) showToast(t(key), 'success', 5000);
            }
        }
    });

    EigennamenClient.on('cardRevealed', (data: CardRevealedData) => {
        // Skip stale reveals during a full state resync
        if (state.resyncInProgress) return;
        // Clear per-card reveal tracking for the revealed card
        if (data.index !== undefined) {
            state.revealingCards.delete(data.index);
            state.revealTimestamps.delete(data.index);
            const revealTimeout = state.revealTimeouts.get(data.index);
            if (revealTimeout) {
                clearTimeout(revealTimeout);
                state.revealTimeouts.delete(data.index);
            }
        }
        state.isRevealingCard = state.revealingCards.size > 0;

        // Remove pending visual state from the revealed card
        if (data.index !== undefined) {
            const card = document.querySelector(`.card[data-index="${data.index}"]`);
            if (card) card.classList.remove('revealing');
        }

        if (data.index !== undefined) {
            revealCardFromServer(data.index, data);
            playNotificationSound('reveal');

            // Announce card reveal to screen readers
            const word = data.word || (state.gameState.words && state.gameState.words[data.index]) || '';
            const type = data.type || '';
            if (word) {
                announceToScreenReader(t('game.cardRevealedAnnounce', { word, type }));
            }
        }

        // Update Duet info if present
        if (data.timerTokens !== undefined || data.greenFound !== undefined) {
            updateDuetInfoBar(data.greenFound || 0, data.timerTokens);
        }

        // Update match mode scores if present
        if (data.redMatchScore !== undefined || data.blueMatchScore !== undefined) {
            if (typeof data.redMatchScore === 'number') state.gameState.redMatchScore = data.redMatchScore;
            if (typeof data.blueMatchScore === 'number') state.gameState.blueMatchScore = data.blueMatchScore;
            updateMatchScoreboard();
        }
    });

    EigennamenClient.on('clueGiven', (data: ClueGivenData) => {
        if (state.resyncInProgress) return;
        if (!data || !data.word) return;

        // A new clue invalidates any prior advisor suggestions; fresh ones (if the
        // team has an advisor bot) arrive on the game:botSuggestion event below.
        clearBotSuggestions();

        // Reflect the clue in game state so clue-aware UI (and guess limiting)
        // stays in sync. guessesAllowed of 0 means unlimited.
        state.gameState.currentClue = {
            word: data.word,
            number: data.number,
            team: data.team,
            guessesAllowed: data.guessesAllowed,
            spymaster: data.spymaster?.nickname,
        };
        state.gameState.guessesUsed = 0;
        if (typeof data.guessesAllowed === 'number') {
            state.gameState.guessesAllowed = data.guessesAllowed;
        }

        updateTurnIndicator();
        updateControls();

        // Surface the clue to all players (clickers, spectators, and the
        // spymaster's own confirmation). The clue word is rendered via
        // textContent inside showToast, so it is safe to pass directly.
        const teamName = data.team === 'red' ? state.teamNames.red : state.teamNames.blue;
        const message = t('game.clueGivenAnnounce', {
            team: teamName,
            word: data.word,
            number: String(data.number),
        });
        showToast(message, 'info', 5000);
        announceToScreenReader(message);
        playNotificationSound('reveal');
        updateClueUI();
        logClue(data.team, data.word, data.number);
    });

    // Advisor bot → ranked guess suggestions for the current clue (advisory only;
    // the human clicker still reveals). Server sends to the whole room.
    EigennamenClient.on('botSuggestion', (data: BotSuggestionData) => {
        if (!data || !Array.isArray(data.suggestions)) return;
        // Only surface suggestions to the advised team and watchers (observers /
        // spectators). The opposing team shouldn't see the other side's hints.
        const relevant = state.isObserver || !state.playerTeam || state.playerTeam === data.team;
        if (!relevant) return;
        if (state.resyncInProgress) {
            // Do NOT drop the event like the other gated handlers: suggestions
            // are absent from the resync snapshot and the advisor de-dupes per
            // game state, so a drop is permanent — the human clicker this
            // advises is the only actor left to change the state, and the
            // badge would never appear. Hold it; the resync completion flushes
            // it (flushPendingBotSuggestion).
            state.pendingBotSuggestion = {
                suggestions: data.suggestions,
                advisor: data.advisor?.nickname ?? null,
            };
            return;
        }
        state.botSuggestions = data.suggestions;
        state.botSuggestionAdvisor = data.advisor?.nickname ?? null;
        renderBotSuggestions();
        if (data.suggestions.length > 0) {
            const who = data.advisor?.nickname || 'Advisor';
            announceToScreenReader(t('bots.advisorSuggests', { advisor: who, count: String(data.suggestions.length) }));
        }
    });

    EigennamenClient.on('turnEnded', (data: TurnEndedData) => {
        if (state.resyncInProgress) return;
        if (data.currentTurn) {
            const previousTurn = state.gameState.currentTurn;
            // Update turn locally
            state.gameState.currentTurn = data.currentTurn;

            // Reset clue and guess state for new turn
            state.gameState.currentClue = null;
            state.gameState.guessesUsed = 0;
            state.gameState.guessesAllowed = 0;
            clearBotSuggestions();

            updateTurnIndicator();
            updateRoleBanner();
            updateControls();
            // Re-render board so the no-click class updates for the new turn's team
            renderBoard();

            // Check and send notifications if it's now our turn
            checkAndNotifyTurn(data.currentTurn, previousTurn);

            // Announce turn change
            const newTeamName = data.currentTurn === 'red' ? state.teamNames.red : state.teamNames.blue;
            announceToScreenReader(t('game.turnEndedAnnounce', { team: newTeamName }));
        }
    });

    EigennamenClient.on('gameOver', (data: GameOverData) => {
        // Close any open confirm/forfeit dialogs — the game has ended
        // (prevents stale dialogs when game ends naturally while dialog is open)
        closeModal('confirm-modal');
        closeModal('confirm-forfeit-modal');

        // Sync all card types from server so non-spymasters can see the full board
        if (data.types && Array.isArray(data.types)) {
            state.gameState.types = data.types;
        }
        if (data.duetTypes && Array.isArray(data.duetTypes)) {
            state.gameState.duetTypes = data.duetTypes;
        }
        state.gameState.gameOver = true;
        state.gameState.winner = data.winner || null;
        state.gameState.endReason = data.reason ?? null;

        if (state.gameMode === 'duet') {
            const duetWin = data.reason === 'completed';
            showGameOver(duetWin ? 'red' : null, data.reason);
        } else {
            showGameOver(data.winner || null, data.reason);
        }
        setTabNotification(false);
        playNotificationSound('gameOver');
        clearBotSuggestions();
        updateForfeitButton();
        updateRecapButton();
        // A game can end while the local spymaster's clue form is open (opponent
        // forfeit, assassin reveal, timer/duet-token expiry). Recompute so the
        // form hides instead of staying interactable after game over.
        updateClueUI();
        // Observers get room/team chat back once the game is over (R83).
        updateChatForRole();
    });

    // Host paused the game — show the board overlay and freeze interaction.
    EigennamenClient.on('gamePaused', (data: GamePausedData) => {
        state.gamePaused = true;
        renderPauseState(data.pausedBy);
        const who = data.pausedBy || t('game.theHost');
        const msg = t('game.pausedToast', { nickname: who });
        showToast(msg, 'info', 4000);
        announceToScreenReader(msg);
    });

    // Host resumed the game — hide the overlay and restore play.
    EigennamenClient.on('gameResumed', (data: GameResumedData) => {
        state.gamePaused = false;
        renderPauseState();
        const who = data.resumedBy || t('game.theHost');
        const msg = t('game.resumedToast', { nickname: who });
        showToast(msg, 'success', 4000);
        announceToScreenReader(msg);
    });

    // Handle spymaster view (card types for spymasters)
    EigennamenClient.on('spymasterView', (data: SpymasterViewData) => {
        let changed = false;
        if (data.types && Array.isArray(data.types)) {
            state.gameState.types = data.types;
            changed = true;
        }
        if (data.duetTypes && Array.isArray(data.duetTypes)) {
            state.gameState.duetTypes = data.duetTypes;
            changed = true;
        }
        if (data.cardScores && Array.isArray(data.cardScores)) {
            state.gameState.cardScores = data.cardScores;
            changed = true;
        }
        if (changed) {
            renderBoard();
        }
    });

    // Match mode: round ended (round over but match continues)
    EigennamenClient.on('game:roundEnded', (data: RoundEndedData) => {
        if (!data.roundResult) return;

        // Update cumulative match scores
        state.gameState.redMatchScore = data.redMatchScore ?? state.gameState.redMatchScore;
        state.gameState.blueMatchScore = data.blueMatchScore ?? state.gameState.blueMatchScore;
        state.gameState.matchRound = data.matchRound ?? state.gameState.matchRound;

        // Append round result to history
        if (!state.gameState.roundHistory) state.gameState.roundHistory = [];
        state.gameState.roundHistory.push(data.roundResult);

        updateMatchScoreboard();
        showRoundSummary(data.roundResult, data.redMatchScore, data.blueMatchScore);
    });

    // Ready check status updates
    EigennamenClient.on('game:readyStatus', (data: ReadyStatusData) => {
        if (data.players) {
            state.readyCheck = {
                active: true,
                players: data.players,
                startedBy: data.startedBy || '',
                timeout: data.timeout || 30,
            };
            console.log('[ReadyCheck] Started by', data.startedBy, 'with', data.players.length, 'players');
        } else if (data.playerReady) {
            if (state.readyCheck && state.readyCheck.players) {
                const player = state.readyCheck.players.find((p) => p.playerId === data.playerReady!.playerId);
                if (player) {
                    player.ready = true;
                }
            }
            console.log('[ReadyCheck] Player ready:', data.playerReady.nickname);
        }
    });

    // Match mode: match over (final round complete, overall winner determined)
    EigennamenClient.on('game:matchOver', (data: MatchOverData) => {
        if (!data.roundResult) return;

        state.gameState.redMatchScore = data.redMatchScore ?? state.gameState.redMatchScore;
        state.gameState.blueMatchScore = data.blueMatchScore ?? state.gameState.blueMatchScore;
        state.gameState.matchOver = true;
        state.gameState.matchWinner = data.matchWinner ?? null;

        if (!state.gameState.roundHistory) state.gameState.roundHistory = [];
        state.gameState.roundHistory.push(data.roundResult);

        updateMatchScoreboard();
        showMatchOverSummary(data);
        playNotificationSound('gameOver');
    });
}

/**
 * Show a round summary toast/modal for match mode.
 */
function showRoundSummary(
    roundResult: RoundEndedData['roundResult'],
    redMatchScore: number,
    blueMatchScore: number
): void {
    const roundWinner = roundResult.roundWinner;
    const winnerName = roundWinner === 'red' ? state.teamNames.red : state.teamNames.blue;
    // Was a hardcoded English fragment shipped to de/es/fr users (N18).
    const bonusText = roundResult.redBonusAwarded || roundResult.blueBonusAwarded ? t('game.roundBonusSuffix') : '';

    const msg = t('game.roundComplete', {
        round: String(roundResult.roundNumber),
        team: winnerName,
        bonus: bonusText,
        red: state.teamNames.red,
        redScore: String(redMatchScore),
        blueScore: String(blueMatchScore),
        blue: state.teamNames.blue,
    });
    showToast(msg, 'info', 8000);
}

/**
 * Show the match-over summary.
 */
function showMatchOverSummary(data: MatchOverData): void {
    const winnerName = data.matchWinner === 'red' ? state.teamNames.red : state.teamNames.blue;
    const msg = t('game.matchOverWinner', {
        team: winnerName,
        redScore: String(data.redMatchScore),
        blueScore: String(data.blueMatchScore),
    });
    showToast(msg, 'success', 12000);
    announceToScreenReader(msg);
}
