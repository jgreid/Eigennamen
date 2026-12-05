import type { Server as HttpServer } from 'http';

import logger from './utils/logger';

/** Kept below fly.toml's kill_timeout (15s) so it fires before Fly SIGKILLs the machine. */
export const FORCE_EXIT_MS = 10000;
/** Per-dependency budget for the final Redis disconnect. */
export const REDIS_DISCONNECT_TIMEOUT_MS = 3000;

export interface ShutdownDeps {
    server: Pick<HttpServer, 'close' | 'closeAllConnections'>;
    stopMemoryMonitoring: () => void;
    cleanupAllTimers: () => void;
    cleanupSocketModule: () => Promise<void>;
    disconnectRedis: () => Promise<unknown>;
    exit: (code: number) => void;
    forceExitMs?: number;
}

/**
 * Build the process's graceful-shutdown handler (extracted from index.ts so it
 * can be tested). Guarded against duplicate signals.
 *
 * R81: the force-exit timer is armed FIRST. It used to be armed only after
 * `cleanupSocketModule()` resolved, so a throw there (or a hang) rejected the
 * handler before any timer existed: the process neither exited nor disconnected
 * Redis and sat until Fly's SIGKILL. Each cleanup step is now isolated, so one
 * failing step can't skip the rest.
 */
export function createShutdownHandler(deps: ShutdownDeps): (signal: string) => Promise<void> {
    let isShuttingDown = false;
    const forceExitMs = deps.forceExitMs ?? FORCE_EXIT_MS;

    const step = async (name: string, fn: () => unknown): Promise<void> => {
        try {
            await fn();
        } catch (error) {
            logger.error(`Shutdown step "${name}" failed:`, error);
        }
    };

    return async (signal: string): Promise<void> => {
        if (isShuttingDown) {
            logger.info(`${signal} received, shutdown already in progress`);
            return;
        }
        isShuttingDown = true;
        logger.info(`${signal} received, shutting down gracefully`);

        const forceTimer = setTimeout(() => {
            logger.error('Forced shutdown after timeout');
            deps.exit(1);
        }, forceExitMs);
        forceTimer.unref?.();

        await step('stop memory monitoring', deps.stopMemoryMonitoring);
        // Clean up all active timers first (prevents pending callbacks)
        await step('timers', deps.cleanupAllTimers);
        logger.info('All timers cleaned up');
        // Clean up socket module (notify clients, drain, disconnect)
        await step('socket module', deps.cleanupSocketModule);

        // Stop accepting new connections
        deps.server.close(() => {
            logger.info('HTTP server closed');
            const disconnect = Promise.race([
                deps.disconnectRedis().then(() => logger.info('Redis disconnected')),
                new Promise<void>((resolve) => {
                    const t = setTimeout(() => {
                        logger.warn(`Redis disconnect timed out after ${REDIS_DISCONNECT_TIMEOUT_MS}ms`);
                        resolve();
                    }, REDIS_DISCONNECT_TIMEOUT_MS);
                    t.unref?.();
                }),
            ]).catch((error: unknown) => logger.error('Error during cleanup:', error));
            void disconnect.then(() => {
                clearTimeout(forceTimer);
                deps.exit(0);
            });
        });

        // Destroy any still-open connections so server.close()'s callback
        // actually fires. cleanupSocketModule() above has already gracefully
        // drained the Socket.io clients, but a long-lived HTTP response — most
        // notably the admin SSE stats stream — keeps its socket open indefinitely
        // and would otherwise block close() until Fly's SIGKILL, skipping the
        // clean Redis disconnect. (B14)
        await step('close connections', () => deps.server.closeAllConnections());
    };
}
