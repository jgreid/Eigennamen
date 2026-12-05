/**
 * R15: the module-load watchdog in public/js/app-fallback.js used to fire at a
 * flat 3 s and wipe caches + reload on any slow first load. It now waits a
 * grace period and keeps waiting while the document is still loading.
 */
import * as fs from 'fs';
import * as path from 'path';

const SCRIPT = fs.readFileSync(path.join(__dirname, '../../../public/js/app-fallback.js'), 'utf8');

describe('app-fallback module-load watchdog', () => {
    let readyState: DocumentReadyState;
    let cacheKeys: jest.Mock;

    beforeEach(() => {
        jest.useFakeTimers();
        readyState = 'loading';
        Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState });
        cacheKeys = jest.fn(() => new Promise(() => undefined)); // never settles: no reload in jsdom
        (window as unknown as { caches: unknown }).caches = { keys: cacheKeys, delete: jest.fn() };
        sessionStorage.clear();
        (window as unknown as { __appModuleLoaded: boolean }).__appModuleLoaded = false;
        // Run it the way the page does: as a classic (non-module) script.
        const script = document.createElement('script');
        script.textContent = SCRIPT;
        document.head.appendChild(script);
        script.remove();
    });

    afterEach(() => {
        jest.useRealTimers();
        delete (window as unknown as { caches?: unknown }).caches;
    });

    test('does not act within the old 3 s window or before the grace period', () => {
        jest.advanceTimersByTime(9000);
        expect(cacheKeys).not.toHaveBeenCalled();
    });

    test('keeps waiting while the document is still loading', () => {
        jest.advanceTimersByTime(20000);
        expect(cacheKeys).not.toHaveBeenCalled();
    });

    test('treats the module as failed once the page has loaded without it', () => {
        jest.advanceTimersByTime(10000);
        expect(cacheKeys).not.toHaveBeenCalled();
        readyState = 'complete';
        jest.advanceTimersByTime(2000);
        expect(cacheKeys).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem('eigennamen-cache-bust-reload')).toBe('1');
    });

    test('gives up waiting after the maximum even if the document never completes', () => {
        jest.advanceTimersByTime(32000);
        expect(cacheKeys).toHaveBeenCalledTimes(1);
    });

    test('does nothing when the module loaded', () => {
        (window as unknown as { __appModuleLoaded: boolean }).__appModuleLoaded = true;
        readyState = 'complete';
        jest.advanceTimersByTime(60000);
        expect(cacheKeys).not.toHaveBeenCalled();
    });
});

export {};
