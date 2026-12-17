/**
 * @jest-environment jsdom
 *
 * Room-ready panel (R88): seat planning for one-click bots, the toast hush, and
 * the panel's invite link.
 */
const mockAddBot = jest.fn();
const mockClient = { player: { isHost: true }, addBot: mockAddBot };

jest.mock('../../frontend/ui', () => ({
    openModal: jest.fn(),
    closeModal: jest.fn(),
    showToast: jest.fn(),
}));
jest.mock('../../frontend/i18n', () => ({ t: (k: string) => k }));
jest.mock('../../frontend/utils', () => ({ copyToClipboard: jest.fn(async () => true) }));
jest.mock('../../frontend/clientAccessor', () => ({
    getClient: () => mockClient,
    isClientConnected: () => true,
}));
jest.mock('../../frontend/roles', () => ({ setClicker: jest.fn() }));
jest.mock('../../frontend/multiplayerUI', () => ({
    buildInviteLink: (code: string) => `https://example.test/?room=${code}`,
}));

import {
    planSeatFill,
    fillEmptySeatsWithBots,
    openRoomReady,
    isRoomSetupQuiet,
    quietRoomSetupToasts,
    copyRoomReadyLink,
} from '../../frontend/roomReady';
import { state } from '../../frontend/state';
import { openModal, closeModal, showToast } from '../../frontend/ui';
import { setClicker } from '../../frontend/roles';
import { copyToClipboard } from '../../frontend/utils';

describe('planSeatFill', () => {
    test('an empty room: host takes red clicker, bots take the other three seats', () => {
        const plan = planSeatFill([{ team: null, role: 'spectator' }], { team: null, role: null });
        expect(plan.mySeat).toEqual({ team: 'red', role: 'clicker' });
        expect(plan.bots).toEqual([
            { team: 'red', role: 'spymaster' },
            { team: 'blue', role: 'spymaster' },
            { team: 'blue', role: 'clicker' },
        ]);
    });

    test('a seated host is not moved; only empty seats get bots', () => {
        const players = [
            { team: 'blue', role: 'spymaster' },
            { team: 'red', role: 'clicker' },
        ];
        const plan = planSeatFill(players, { team: 'blue', role: 'spymaster' });
        expect(plan.mySeat).toBeNull();
        expect(plan.bots).toEqual([
            { team: 'red', role: 'spymaster' },
            { team: 'blue', role: 'clicker' },
        ]);
    });

    test('unseated host falls back to the blue clicker seat when red clicker is taken', () => {
        const plan = planSeatFill([{ team: 'red', role: 'clicker' }], { team: null, role: null });
        expect(plan.mySeat).toEqual({ team: 'blue', role: 'clicker' });
        expect(plan.bots).toHaveLength(2);
    });

    test('observers, advisors and spectators do not hold seats', () => {
        const plan = planSeatFill(
            [
                { team: 'red', role: 'advisor' },
                { team: null, role: 'observer' },
            ],
            { team: null, role: null }
        );
        expect(plan.bots).toHaveLength(3);
    });

    test('a full room plans nothing', () => {
        const full = [
            { team: 'red', role: 'spymaster' },
            { team: 'red', role: 'clicker' },
            { team: 'blue', role: 'spymaster' },
            { team: 'blue', role: 'clicker' },
        ];
        expect(planSeatFill(full, { team: null, role: null })).toEqual({ mySeat: null, bots: [] });
    });
});

describe('fillEmptySeatsWithBots', () => {
    beforeEach(() => {
        state.multiplayerPlayers = [];
        state.playerTeam = null;
        state.spymasterTeam = null;
        state.clickerTeam = null;
        mockClient.player.isHost = true;
    });

    test('seats the host, adds smart intermediate bots, and closes the panel', () => {
        fillEmptySeatsWithBots();
        expect(setClicker).toHaveBeenCalledWith('red');
        expect(mockAddBot.mock.calls).toEqual([
            ['red', 'spymaster', 'embeddingSpymaster', 'intermediate'],
            ['blue', 'spymaster', 'embeddingSpymaster', 'intermediate'],
            ['blue', 'clicker', 'greedyClicker', 'intermediate'],
        ]);
        expect(closeModal).toHaveBeenCalledWith('room-ready-modal');
    });

    test('a non-host gets a warning and nothing is added', () => {
        mockClient.player.isHost = false;
        fillEmptySeatsWithBots();
        expect(mockAddBot).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('bots.hostOnly', 'warning');
    });
});

describe('panel and toast hush', () => {
    beforeEach(() => {
        document.body.innerHTML = `
            <input id="room-ready-link" /><strong id="room-ready-code"></strong>
            <button id="room-ready-share" hidden></button><div id="room-ready-bots"></div>`;
    });

    test('openRoomReady fills in the invite link and code, and hides bots for duet', () => {
        state.gameMode = 'duet';
        openRoomReady('k7m-q2x');
        expect((document.getElementById('room-ready-link') as HTMLInputElement).value).toBe(
            'https://example.test/?room=k7m-q2x'
        );
        expect(document.getElementById('room-ready-code')!.textContent).toBe('k7m-q2x');
        expect(document.getElementById('room-ready-bots')!.hidden).toBe(true);
        expect(openModal).toHaveBeenCalledWith('room-ready-modal');
        state.gameMode = 'match';
    });

    test('the copy button copies the invite link', async () => {
        openRoomReady('abc-def');
        await copyRoomReadyLink();
        expect(copyToClipboard).toHaveBeenCalledWith('https://example.test/?room=abc-def');
        expect(showToast).toHaveBeenCalledWith('toast.inviteLinkCopied', 'success', 2000);
    });

    test('setup toasts are quiet for a few seconds after creating a room', () => {
        jest.useFakeTimers();
        try {
            expect(isRoomSetupQuiet()).toBe(false);
            quietRoomSetupToasts();
            expect(isRoomSetupQuiet()).toBe(true);
            jest.advanceTimersByTime(7000);
            expect(isRoomSetupQuiet()).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });
});
