/**
 * "Your room is ready" panel (R88), shown to the host right after creating a room.
 *
 * Replaces the old 8-second "Game created! Share Room ID" toast, which stacked
 * with the settings and game-started toasts over the team buttons. The panel
 * puts the invite link front and centre (copy, or the OS share sheet where the
 * browser has one), and offers a one-click "fill empty seats with bots" so a
 * host who is alone, or short of players, can start playing at once.
 */
import { state } from './state.js';
import { t } from './i18n.js';
import { openModal, closeModal, showToast } from './ui.js';
import { copyToClipboard } from './utils.js';
import { buildInviteLink } from './multiplayerUI.js';
import { getClient, isClientConnected } from './clientAccessor.js';
import { strategyFor } from './botsUI.js';
import { setClicker } from './roles.js';
import { logger } from './logger.js';

export type SeatTeam = 'red' | 'blue';
export type SeatRole = 'spymaster' | 'clicker';
export interface Seat {
    team: SeatTeam;
    role: SeatRole;
}
interface SeatHolder {
    team?: string | null;
    role?: string | null;
}

/** Every team seat, in the order bots fill them. */
const ALL_SEATS: readonly Seat[] = [
    { team: 'red', role: 'spymaster' },
    { team: 'blue', role: 'spymaster' },
    { team: 'red', role: 'clicker' },
    { team: 'blue', role: 'clicker' },
];

/** Default skill for one-click bots: the documented middle rung. */
const FILL_BOT_SKILL = 'intermediate';

/** How long after creating a room the routine setup toasts stay quiet. */
const QUIET_SETUP_TOASTS_MS = 6000;
let quietUntil = 0;

/**
 * Plan a one-click fill. If the host holds no seat, they take a free Clicker
 * seat (red first), since guessing is the easiest way in; bots take every other
 * empty seat. Pure, so it is unit-tested without sockets.
 */
export function planSeatFill(players: readonly SeatHolder[], me: SeatHolder): { mySeat: Seat | null; bots: Seat[] } {
    const isSeat = (p: SeatHolder): boolean =>
        (p.team === 'red' || p.team === 'blue') && (p.role === 'spymaster' || p.role === 'clicker');
    const taken = new Set(players.filter(isSeat).map((p) => `${p.team}:${p.role}`));
    const free = ALL_SEATS.filter((s) => !taken.has(`${s.team}:${s.role}`));

    let mySeat: Seat | null = null;
    if (!isSeat(me)) {
        mySeat = free.find((s) => s.role === 'clicker') ?? null;
    }
    const bots = free.filter((s) => s !== mySeat);
    return { mySeat, bots };
}

/** The routine "settings updated" / "game started" toasts are redundant while the panel opens. */
export function isRoomSetupQuiet(): boolean {
    return Date.now() < quietUntil;
}

/** Call when the host's room is created, before its settings/game-start echoes arrive. */
export function quietRoomSetupToasts(): void {
    quietUntil = Date.now() + QUIET_SETUP_TOASTS_MS;
}

/** Open the panel for a freshly created room. */
export function openRoomReady(roomCode: string): void {
    const link = buildInviteLink(roomCode);
    const linkInput = document.getElementById('room-ready-link') as HTMLInputElement | null;
    if (linkInput) linkInput.value = link;
    const codeEl = document.getElementById('room-ready-code');
    if (codeEl) codeEl.textContent = roomCode;
    const shareBtn = document.getElementById('room-ready-share');
    if (shareBtn) shareBtn.hidden = typeof navigator.share !== 'function';
    // Bots play classic and match; duet is a two-player co-op seat layout.
    const botsBox = document.getElementById('room-ready-bots');
    if (botsBox) botsBox.hidden = state.gameMode === 'duet';
    openModal('room-ready-modal');
}

export function closeRoomReady(): void {
    closeModal('room-ready-modal');
}

function currentLink(): string {
    return (document.getElementById('room-ready-link') as HTMLInputElement | null)?.value ?? '';
}

export async function copyRoomReadyLink(): Promise<void> {
    const link = currentLink();
    if (!link) return;
    const copied = await copyToClipboard(link);
    showToast(copied ? t('toast.inviteLinkCopied') : t('toast.failedToCopyShort'), copied ? 'success' : 'error', 2000);
}

export async function shareRoomReadyLink(): Promise<void> {
    const link = currentLink();
    if (!link || typeof navigator.share !== 'function') return;
    try {
        await navigator.share({ title: 'Eigennamen', text: t('roomReady.shareText'), url: link });
    } catch (err) {
        // AbortError = the user closed the share sheet; anything else, fall back to copying.
        if ((err as { name?: string } | null)?.name !== 'AbortError') await copyRoomReadyLink();
    }
}

/** Seat the host (if unseated) and add a bot to every other empty seat. */
export function fillEmptySeatsWithBots(): void {
    const client = getClient();
    if (!client || !isClientConnected()) return;
    if (client.player?.isHost !== true) {
        showToast(t('bots.hostOnly'), 'warning');
        return;
    }
    const me: SeatHolder = {
        team: state.playerTeam,
        role: state.spymasterTeam ? 'spymaster' : state.clickerTeam ? 'clicker' : null,
    };
    const { mySeat, bots } = planSeatFill(state.multiplayerPlayers, me);
    if (mySeat) setClicker(mySeat.team);
    for (const seat of bots) {
        client.addBot(seat.team, seat.role, strategyFor(seat.role, 'smart'), FILL_BOT_SKILL);
    }
    logger.debug(`Filled ${bots.length} seat(s) with bots${mySeat ? `; host takes ${mySeat.team} clicker` : ''}`);
    showToast(
        bots.length > 0 ? t('roomReady.botsAdded', { count: String(bots.length) }) : t('roomReady.noFreeSeats'),
        'success',
        3000
    );
    closeRoomReady();
}
