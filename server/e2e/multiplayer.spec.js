// @ts-check
const { test, expect } = require('@playwright/test');
const { sel, goToGame, createRoom, openChat, dismissRoomReady } = require('./helpers');

/**
 * Multiplayer E2E Tests
 *
 * Tests multiplayer room functionality including:
 * - Room creation and joining
 * - Player synchronization
 * - Chat functionality
 */

test.describe('Multiplayer Rooms', () => {
    test('can open multiplayer modal', async ({ page }) => {
        await goToGame(page);

        await page.locator(sel.multiplayerBtn).click();

        const modal = page.locator(sel.multiplayerModal);
        await expect(modal).toHaveClass(/active/);
    });

    test('can create a new room', async ({ page }) => {
        await goToGame(page);

        await page.locator(sel.multiplayerBtn).click();
        await page.locator(sel.modeCreateBtn).click();

        await page.locator(sel.createNickname).fill('TestPlayer');
        const roomId = `ROOM${Date.now()}`;
        await page.locator(sel.createRoomId).fill(roomId);
        await page.locator(sel.mpActionBtn).click();

        await page.waitForSelector(sel.mpIndicatorActive, { timeout: 10000 });

        const roomCode = page.locator(sel.roomCode);
        await expect(roomCode).toBeVisible();
    });

    test('displays player list when in room', async ({ page }) => {
        await createRoom(page, 'HostPlayer');

        // Player list should show the host
        const body = page.locator('body');
        await expect(body).toContainText('HostPlayer');
    });

    test('can close multiplayer modal with escape', async ({ page }) => {
        await goToGame(page);

        await page.locator(sel.multiplayerBtn).click();

        const modal = page.locator(sel.multiplayerModal);
        await expect(modal).toHaveClass(/active/);

        await page.keyboard.press('Escape');
        await expect(modal).not.toHaveClass(/active/);
    });
});

test.describe('Chat Functionality', () => {
    test.beforeEach(async ({ page }) => {
        await createRoom(page, 'ChatTester');
    });

    test('chat input is visible when in room', async ({ page }) => {
        await openChat(page);
        const chatInput = page.locator(sel.chatInput);
        await expect(chatInput).toBeVisible();
    });

    test('can send a chat message', async ({ page }) => {
        await openChat(page);
        const chatInput = page.locator(sel.chatInput);
        await chatInput.fill('Hello, world!');
        await chatInput.press('Enter');

        const chatMessages = page.locator(sel.chatMessages);
        await expect(chatMessages).toContainText('Hello, world!');
    });

    test('chat messages show sender name', async ({ page }) => {
        await openChat(page);
        const chatInput = page.locator(sel.chatInput);
        await chatInput.fill('Test message');
        await chatInput.press('Enter');

        const chatMessages = page.locator(sel.chatMessages);
        await expect(chatMessages).toContainText('ChatTester');
    });
});

test.describe('Room Settings', () => {
    test.beforeEach(async ({ page }) => {
        await createRoom(page, 'SettingsTester');
    });

    test('host can see start game button', async ({ page }) => {
        const startBtn = page.locator(sel.startGameBtn);
        await expect(startBtn).toBeVisible();
    });

    test('host badge is visible for room creator', async ({ page }) => {
        // A "Host" badge renders in both the role banner and the player list;
        // the player-list copy sits inside the collapsed player panel, so assert
        // on the always-visible role-banner one (scoped to avoid a strict match).
        const hostBadge = page.locator(sel.roleBanner).locator('.host-badge');
        await expect(hostBadge.first()).toBeVisible();
    });
});

/**
 * Two-player game flow test
 */
test.describe('Two-Player Game Flow', () => {
    test('two players can join and start a game', async ({ browser }) => {
        const player1Context = await browser.newContext();
        const player2Context = await browser.newContext();

        const player1 = await player1Context.newPage();
        const player2 = await player2Context.newPage();

        try {
            // Player 1: Create room
            await goToGame(player1);
            await player1.locator(sel.multiplayerBtn).click();
            await player1.locator(sel.modeCreateBtn).click();

            await player1.locator(sel.createNickname).fill('Player1');
            const roomId = `E2ETEST${Date.now()}`;
            await player1.locator(sel.createRoomId).fill(roomId);
            await player1.locator(sel.mpActionBtn).click();

            await player1.waitForSelector(sel.mpIndicatorActive, { timeout: 15000 });

            // Player 2: Join the room
            await goToGame(player2);
            await player2.locator(sel.multiplayerBtn).click();
            await player2.locator(sel.modeJoinBtn).click();

            await player2.locator(sel.joinNickname).fill('Player2');
            await player2.locator(sel.joinRoomId).fill(roomId);
            await player2.locator(sel.mpActionBtn).click();

            await player2.waitForSelector(sel.mpIndicatorActive, { timeout: 15000 });

            // Verify both players see each other
            await expect(player1.locator('body')).toContainText('Player2');
            await expect(player2.locator('body')).toContainText('Player1');

            // Player count should show 2
            const player1Count = player1.locator(sel.playerCount);
            await expect(player1Count).toContainText('2');
        } finally {
            await player1Context.close();
            await player2Context.close();
        }
    });

    test('host can start game with another player', async ({ browser }) => {
        const player1Context = await browser.newContext();
        const player2Context = await browser.newContext();

        const player1 = await player1Context.newPage();
        const player2 = await player2Context.newPage();

        try {
            // Player 1: Create room
            await goToGame(player1);
            await player1.locator(sel.multiplayerBtn).click();
            await player1.locator(sel.modeCreateBtn).click();

            // "Host" is a reserved nickname (shared/validation RESERVED_NAMES),
            // so use a non-reserved name or room creation is rejected.
            await player1.locator(sel.createNickname).fill('HostPlayer');
            // Room IDs are capped at 20 chars (createRoomIdSchema); a 13-digit
            // timestamp leaves 7 for the prefix — "START" keeps us under the cap.
            const roomId = `START${Date.now()}`;
            await player1.locator(sel.createRoomId).fill(roomId);
            await player1.locator(sel.mpActionBtn).click();

            await player1.waitForSelector(sel.mpIndicatorActive, { timeout: 15000 });
            await dismissRoomReady(player1);

            // Player 2: Join the room
            await goToGame(player2);
            await player2.locator(sel.multiplayerBtn).click();

            await player2.locator(sel.joinNickname).fill('Guest');
            await player2.locator(sel.joinRoomId).fill(roomId);
            await player2.locator(sel.mpActionBtn).click();

            await player2.waitForSelector(sel.mpIndicatorActive, { timeout: 15000 });

            // Host joins a team
            const redTeamBtn = player1.locator(sel.teamRedBtn);
            if (await redTeamBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
                await redTeamBtn.click();
            }

            // Start game button should be visible for host
            const startGameBtn = player1.locator(sel.startGameBtn);
            await expect(startGameBtn).toBeVisible({ timeout: 5000 });
        } finally {
            await player1Context.close();
            await player2Context.close();
        }
    });
});

test.describe('Invite links', () => {
    // Regression: a shared /?room=<code> link used to start a throwaway local
    // game, whose URL rewrite erased the room code before the Join dialog could
    // read it, so the friend never saw the Join dialog.
    test('opening a ?room= link shows the Join dialog pre-filled and joins the room', async ({ browser }) => {
        const hostContext = await browser.newContext();
        const guestContext = await browser.newContext();
        try {
            const host = await hostContext.newPage();
            const roomId = await createRoom(host, 'LinkHost');

            const guest = await guestContext.newPage();
            await guest.goto(`/?room=${encodeURIComponent(roomId)}`);

            const modal = guest.locator(sel.multiplayerModal);
            await expect(modal).toHaveClass(/active/, { timeout: 10000 });
            await expect(guest.locator(sel.joinRoomId)).toHaveValue(roomId);
            // No local game was started underneath: the URL still carries the room only.
            expect(new URL(guest.url()).searchParams.get('room')).toBe(roomId);
            expect(new URL(guest.url()).searchParams.has('game')).toBe(false);

            await guest.locator(sel.joinNickname).fill('LinkGuest');
            await guest.locator(sel.mpActionBtn).click();
            await guest.waitForSelector(sel.mpIndicatorActive, { timeout: 15000 });
            await expect(host.locator('body')).toContainText('LinkGuest', { timeout: 10000 });
        } finally {
            await hostContext.close();
            await guestContext.close();
        }
    });
});
