// @ts-check
const { test, expect } = require('@playwright/test');
const { sel } = require('./helpers');

/**
 * First-time host flow (R88, R89): host with the Room ID left blank, get the
 * "room ready" panel with a generated invite link, then one click seats the
 * host and fills the other seats with bots.
 */
test.describe('First-run hosting', () => {
    test('blank Room ID gets a generated code, and one click fills the seats with bots', async ({ page }) => {
        test.setTimeout(60000);
        await page.goto('/');
        await page.locator(sel.setupScreen).waitFor({ state: 'visible', timeout: 10000 });

        const hostForm = page.locator(sel.setupHostForm);
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline && !(await hostForm.isVisible().catch(() => false))) {
            await page
                .locator(sel.setupHostBtn)
                .click({ timeout: 2000, force: true })
                .catch(() => {});
            await page.waitForTimeout(300);
        }
        await page.locator(sel.setupHostNickname).fill('FirstRun');
        await expect(page.locator(sel.setupHostRoomId)).toHaveValue('');
        await page.locator(sel.setupHostSubmitBtn).click();

        const panel = page.locator('[data-testid="room-ready-modal"]');
        await expect(panel).toHaveClass(/active/, { timeout: 15000 });
        const link = await page.locator('[data-testid="room-ready-link"]').inputValue();
        const code = new URL(link).searchParams.get('room');
        expect(code).toMatch(/^[a-z2-9]{3}-[a-z2-9]{3}$/);
        expect(new URL(page.url()).searchParams.get('room')).toBe(code);

        await page.locator('[data-testid="room-ready-fill-bots"]').click();
        await expect(panel).not.toHaveClass(/active/);
        // Host + three bots, and the host holds the red Clicker seat.
        await expect(page.locator(sel.playerCount)).toContainText('4', { timeout: 15000 });
        await expect(page.locator(sel.roleBanner)).toContainText(/clicker/i, { timeout: 10000 });
    });
});
