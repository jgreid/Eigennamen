/**
 * Whether the user has left the setup screen for a game (local or online), and
 * the one place that switches the page from the setup screen to the app layout.
 *
 * Kept in its own module so both the setup screen and the multiplayer modal can
 * start a session without importing each other (setupScreen already imports
 * multiplayer.ts).
 */
let sessionStarted = false;

export function hasSessionStarted(): boolean {
    return sessionStarted;
}

/** Hide the setup screen and show the app layout. */
export function hideSetupScreen(): void {
    const setupScreen = document.getElementById('setup-screen');
    const appLayout = document.getElementById('app-layout');
    if (setupScreen) setupScreen.hidden = true;
    if (appLayout) appLayout.hidden = false;
}

/**
 * Mark the session started and reveal the app. Called on every path into a game,
 * including a join or create from the multiplayer modal opened by an invite link
 * (where the setup screen is still the backdrop).
 */
export function startSession(): void {
    sessionStarted = true;
    hideSetupScreen();
}

/** Test-only: reset the flag between tests. */
export function resetSessionStartedForTests(): void {
    sessionStarted = false;
}
