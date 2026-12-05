/**
 * Chat Module Extended Tests
 *
 * Tests updateChatForRole role-based UI switching.
 * Core handleChatMessage rendering tests are in chat.test.ts.
 */

const mockSendMessage = jest.fn();
const mockSendSpectatorChatFn = jest.fn();
(globalThis as unknown as Record<string, unknown>).EigennamenClient = {
    sendMessage: mockSendMessage,
    player: { sessionId: 's1', role: 'clicker', team: 'red', nickname: 'Test' },
};

jest.mock('../../frontend/clientAccessor', () => ({
    getClient: () => ({
        player: (EigennamenClient as unknown as Record<string, unknown>).player,
    }),
    isClientConnected: jest.fn(() => true),
}));

jest.mock('../../frontend/multiplayerUI', () => ({
    sendSpectatorChat: (...args: unknown[]) => mockSendSpectatorChatFn(...args),
}));

jest.mock('../../frontend/i18n', () => ({
    t: (key: string) => key,
}));

jest.mock('../../frontend/ui', () => ({
    showToast: jest.fn(),
}));

jest.mock('../../frontend/state', () => ({
    state: {
        isMultiplayerMode: true,
        isObserver: false,
        gameState: { words: [] as string[], gameOver: false },
    },
}));

import { updateChatForRole, usesSpectatorChannel } from '../../frontend/chat';
import { isClientConnected } from '../../frontend/clientAccessor';
import { state } from '../../frontend/state';

function setupChatDOM(): void {
    document.body.innerHTML = `
        <div id="chat-panel" hidden>
            <button id="chat-toggle" aria-expanded="false">Chat</button>
            <div id="chat-body" hidden>
                <div id="chat-messages"></div>
                <input type="text" id="chat-input" />
                <button id="chat-send-btn">Send</button>
                <label class="chat-team-only">
                    <input type="checkbox" id="chat-team-only" />
                    Team Only
                </label>
            </div>
            <span id="chat-unread-badge" hidden></span>
        </div>
    `;
}

beforeEach(() => {
    setupChatDOM();
    jest.clearAllMocks();
    (isClientConnected as jest.Mock).mockReturnValue(true);
    EigennamenClient.player = {
        sessionId: 's1',
        playerId: 'pid-test',
        isHost: false,
        connected: true,
        role: 'clicker',
        team: 'red',
        nickname: 'Test',
    };
    state.isObserver = false;
    state.gameState.words = [];
    state.gameState.gameOver = false;
});

// Note: sendChatMessage is internal (not exported) and driven through initChat's event listeners.
// Since chatInitialized is module-level and persists across tests, we test the underlying
// behavior through handleChatMessage and updateChatForRole instead (which ARE exported).

describe('updateChatForRole', () => {
    test('hides team-only checkbox for spectators', () => {
        EigennamenClient.player = {
            playerId: 'pid-test',
            isHost: false,
            connected: true,
            sessionId: 's1',
            role: 'spectator',
            team: null,
            nickname: 'Spec',
        };

        updateChatForRole();

        const label = document.querySelector('.chat-team-only') as HTMLElement;
        expect(label.hidden).toBe(true);
    });

    test('shows team-only checkbox for team members', () => {
        EigennamenClient.player = {
            playerId: 'pid-test',
            isHost: false,
            connected: true,
            sessionId: 's1',
            role: 'clicker',
            team: 'red',
            nickname: 'P1',
        };

        updateChatForRole();

        const label = document.querySelector('.chat-team-only') as HTMLElement;
        expect(label.hidden).toBe(false);
    });

    test('sets spectator placeholder for spectators', () => {
        EigennamenClient.player = {
            playerId: 'pid-test',
            isHost: false,
            connected: true,
            sessionId: 's1',
            role: 'spectator',
            team: null,
            nickname: 'Spec',
        };

        updateChatForRole();

        const input = document.getElementById('chat-input') as HTMLInputElement;
        expect(input.placeholder).toBe('chat.spectatorChat');
    });

    test('sets normal placeholder for team members', () => {
        EigennamenClient.player = {
            sessionId: 's1',
            playerId: 'pid-p1',
            isHost: false,
            connected: true,
            role: 'clicker',
            team: 'red',
            nickname: 'P1',
        };

        updateChatForRole();

        const input = document.getElementById('chat-input') as HTMLInputElement;
        expect(input.placeholder).toBe('chat.placeholder');
    });
});

describe('observer chat during a live game (R83)', () => {
    function makeObserver(): void {
        EigennamenClient.player = {
            sessionId: 's1',
            playerId: 'pid-obs',
            isHost: false,
            connected: true,
            role: 'observer',
            team: 'red',
            nickname: 'Obs',
        };
        state.isObserver = true;
    }

    test('routes an observer to the spectator channel while a game is live', () => {
        makeObserver();
        state.gameState.words = ['APPLE', 'BANK'];

        expect(usesSpectatorChannel()).toBe(true);
        updateChatForRole();

        expect((document.querySelector('.chat-team-only') as HTMLElement).hidden).toBe(true);
        expect((document.getElementById('chat-input') as HTMLInputElement).placeholder).toBe('chat.spectatorChat');
    });

    test('gives an observer room and team chat back once the game is over', () => {
        makeObserver();
        state.gameState.words = ['APPLE', 'BANK'];
        state.gameState.gameOver = true;

        expect(usesSpectatorChannel()).toBe(false);
        updateChatForRole();

        expect((document.querySelector('.chat-team-only') as HTMLElement).hidden).toBe(false);
        expect((document.getElementById('chat-input') as HTMLInputElement).placeholder).toBe('chat.placeholder');
    });

    test('an observer with no game on the board uses normal chat', () => {
        makeObserver();
        expect(usesSpectatorChannel()).toBe(false);
    });

    test('a non-observer team member keeps team chat during a live game', () => {
        state.gameState.words = ['APPLE'];
        expect(usesSpectatorChannel()).toBe(false);
    });
});
