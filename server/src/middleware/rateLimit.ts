import type { Request, Response, NextFunction } from 'express';

import rateLimit from 'express-rate-limit';
import logger from '../utils/logger';
import { getEnvInt, isRateLimitRelaxed } from '../config/env';
import { incrementCounter, METRIC_NAMES } from '../utils/metrics';
import { SESSION_RATE_LIMIT_MULTIPLIER } from '../config/rateLimits';

interface RateLimitConfig {
    max: number;
    window: number;
}

type RateLimitConfigs = Record<string, RateLimitConfig | undefined>;

interface RateLimitSocket {
    id: string;
    sessionId?: string;
    clientIP?: string;
    handshake?: {
        address?: string;
    };
}

type RateLimiterMiddleware = (socket: RateLimitSocket, data: unknown, next: (error?: Error) => void) => void;

interface LRUEntry {
    key: string;
    map: 'socket' | 'session' | 'ip' | 'global_ip';
    lastActivity: number;
}

interface EventStats {
    event: string;
    count: number;
}

interface RateLimiterMetrics {
    totalRequests: number;
    blockedRequests: number;
    blockedByIP: number;
    blockRate: string;
    uniqueSockets: number;
    uniqueIPs: number;
    activeSocketEntries: number;
    activeIPEntries: number;
    requestsPerMinute: number;
    topRequestedEvents: EventStats[];
    topBlockedEvents: EventStats[];
    uptimeMinutes: number;
}

interface SocketRateLimiter {
    getLimiter: (eventName: string) => RateLimiterMiddleware;
    cleanupSocket: (socketId: string) => void;
    cleanupStale: () => void;
    performLRUEviction: () => number;
    getSize: () => number;
    getMetrics: () => RateLimiterMetrics;
    resetMetrics: () => void;
}

const apiLimiter = rateLimit({
    windowMs: getEnvInt('RATE_LIMIT_WINDOW_MS', 60 * 1000) ?? 60 * 1000,
    max: getEnvInt('RATE_LIMIT_MAX_REQUESTS', 100) ?? 100,
    message: {
        error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests, please try again later',
        },
    },
    standardHeaders: true,
    legacyHeaders: false,
    // Load-test escape hatch — bypasses the limiter only when
    // LOADTEST_RELAX_RATE_LIMITS=true AND not in production (isRateLimitRelaxed
    // is fail-closed in prod), so the bundled load tests can drive real traffic
    // from a single IP. D5.
    skip: () => isRateLimitRelaxed(),
    handler: (req: Request, res: Response, _next: NextFunction, options: { message: unknown }) => {
        logger.warn(`Rate limit exceeded for IP: ${req.ip}`);
        res.status(429).json(options.message);
    },
});

const strictLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: {
        error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests, please try again later',
        },
    },
    standardHeaders: true,
    legacyHeaders: false,
    // Same load-test escape hatch as apiLimiter (fail-closed in production):
    // this limiter now also fronts /health/metrics (R2), which the bundled
    // memory-leak load test polls once per iteration.
    skip: () => isRateLimitRelaxed(),
    handler: (req: Request, res: Response, _next: NextFunction, options: { message: unknown }) => {
        logger.warn(`Strict rate limit exceeded for IP: ${req.ip}`);
        res.status(429).json(options.message);
    },
});

// IP multiplier: allows multiple users on same IP (3x per-socket limit by default).
// SOCKET_IP_RATE_LIMIT_MULTIPLIER raises it for single-IP harnesses: the E2E suite
// drives every browser context from 127.0.0.1, so the default 15 room:create per
// minute per IP was the cause of its "mp-indicator never goes active" flakes.
// Clamped to >= 1 so a typo can't disable the per-IP layer.
const IP_RATE_LIMIT_MULTIPLIER = Math.max(1, getEnvInt('SOCKET_IP_RATE_LIMIT_MULTIPLIER', 3) ?? 3);

// Fail-closed default for any event with no explicit RATE_LIMITS entry (N37).
// getLimiter used to return a pass-through for an unmapped event, which bypassed
// even the global-per-IP cap — so the next handler added without a config entry
// shipped with zero throttling (the P1-5 pattern). A conservative default plus
// the always-on global cap means an unmapped event is throttled, not wide open.
const DEFAULT_RATE_LIMIT: RateLimitConfig = { window: 5000, max: 5 };

// Global IP rate limit: caps total events per IP across ALL event types.
// Prevents bypass of per-event limits by distributing requests across many events.
const GLOBAL_IP_RATE_LIMIT_MAX = parseInt(process.env.GLOBAL_IP_RATE_LIMIT_MAX || '') || 300;
const GLOBAL_IP_RATE_LIMIT_WINDOW_MS = parseInt(process.env.GLOBAL_IP_RATE_LIMIT_WINDOW_MS || '') || 60_000;

const MAX_TRACKED_ENTRIES = parseInt(process.env.RATE_LIMIT_MAX_ENTRIES || '') || 10000;
const LRU_EVICTION_PERCENTAGE = 0.1;

function filterTimestampsInPlace(timestamps: number[], windowStart: number): number {
    let writeIndex = 0;
    for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        if (ts !== undefined && ts > windowStart) {
            timestamps[writeIndex++] = ts;
        }
    }
    timestamps.length = writeIndex;
    return writeIndex;
}

/** Dual-layer rate limiter: per-socket + per-IP */
function createSocketRateLimiter(limits: RateLimitConfigs): SocketRateLimiter {
    const socketRequests = new Map<string, number[]>();
    const sessionRequests = new Map<string, number[]>();
    const ipRequests = new Map<string, number[]>();
    const globalIPRequests = new Map<string, number[]>();
    const socketKeyIndex = new Map<string, Set<string>>();

    let totalRequests = 0;
    let blockedRequests = 0;
    let blockedByIP = 0;
    const MAX_UNIQUE_TRACKING = 10000;
    const METRICS_CLEANUP_THRESHOLD = MAX_UNIQUE_TRACKING * 0.9;
    const uniqueSockets = new Set<string>();
    const uniqueIPs = new Set<string>();
    const eventRequests = new Map<string, number>();
    const eventBlocked = new Map<string, number>();
    const startTime = Date.now();
    let lastMetricsCleanup = Date.now();

    const getSocketIP = (socket: RateLimitSocket): string => {
        return socket.clientIP || socket.handshake?.address || 'unknown';
    };

    // Events we've already warned about, so an unmapped high-traffic event
    // doesn't flood the logs on every call.
    const warnedUnmappedEvents = new Set<string>();

    const getLimiter = (eventName: string): RateLimiterMiddleware => {
        let limit = limits[eventName];
        if (!limit) {
            // Fail-closed (N37): apply the conservative default instead of a
            // pass-through, so an event with no RATE_LIMITS entry is still
            // throttled (per-socket/session/IP) and, crucially, still counts
            // against the global-per-IP cap below.
            if (!warnedUnmappedEvents.has(eventName)) {
                warnedUnmappedEvents.add(eventName);
                logger.warn(
                    `No rate limit configured for socket event "${eventName}" — applying conservative default ` +
                        `(${DEFAULT_RATE_LIMIT.max}/${DEFAULT_RATE_LIMIT.window}ms). Add an explicit RATE_LIMITS entry.`
                );
            }
            limit = DEFAULT_RATE_LIMIT;
        }

        return (socket, _data, next) => {
            // Load-test escape hatch (D5): pass through when
            // LOADTEST_RELAX_RATE_LIMITS=true and not in production
            // (isRateLimitRelaxed is fail-closed in prod). Checked per-call so
            // the env is honored at request time, not baked in at registration.
            if (isRateLimitRelaxed()) return next();

            const socketKey = `${socket.id}:${eventName}`;
            const clientIP = getSocketIP(socket);
            const ipKey = `ip:${clientIP}:${eventName}`;
            const now = Date.now();
            const windowStart = now - limit.window;

            // Track metrics
            totalRequests++;
            if (uniqueSockets.size < MAX_UNIQUE_TRACKING) uniqueSockets.add(socket.id);
            if (uniqueIPs.size < MAX_UNIQUE_TRACKING) uniqueIPs.add(clientIP);
            eventRequests.set(eventName, (eventRequests.get(eventName) || 0) + 1);

            // === Global per-IP rate limiting (across all events) ===
            const globalWindowStart = now - GLOBAL_IP_RATE_LIMIT_WINDOW_MS;
            let globalTimestamps = globalIPRequests.get(clientIP);
            if (!globalTimestamps) {
                globalTimestamps = [];
                globalIPRequests.set(clientIP, globalTimestamps);
            }
            const globalCount = filterTimestampsInPlace(globalTimestamps, globalWindowStart);
            if (globalCount >= GLOBAL_IP_RATE_LIMIT_MAX) {
                blockedRequests++;
                blockedByIP++;
                eventBlocked.set(eventName, (eventBlocked.get(eventName) || 0) + 1);
                incrementCounter(METRIC_NAMES.RATE_LIMIT_HITS, 1, { layer: 'global_ip' });
                logger.warn(`Global IP rate limit exceeded: ${clientIP} (${globalCount} total events in window)`);
                return next(new Error('Global rate limit exceeded'));
            }

            // === Per-socket rate limiting ===
            let socketTimestamps = socketRequests.get(socketKey);
            if (!socketTimestamps) {
                socketTimestamps = [];
                socketRequests.set(socketKey, socketTimestamps);
                if (!socketKeyIndex.has(socket.id)) {
                    socketKeyIndex.set(socket.id, new Set());
                }
                // Safe to cast: we just ensured the key exists above
                (socketKeyIndex.get(socket.id) as Set<string>).add(socketKey);
            }
            const socketCount = filterTimestampsInPlace(socketTimestamps, windowStart);

            if (socketCount >= limit.max) {
                blockedRequests++;
                eventBlocked.set(eventName, (eventBlocked.get(eventName) || 0) + 1);
                incrementCounter(METRIC_NAMES.RATE_LIMIT_HITS, 1, { layer: 'socket' });
                logger.warn(`Socket rate limit exceeded: ${socket.id} for event ${eventName}`);
                return next(new Error('Rate limit exceeded'));
            }

            // === Per-session rate limiting (authenticated connections) ===
            if (socket.sessionId) {
                const sessionKey = `session:${socket.sessionId}:${eventName}`;
                const sessionLimit = limit.max * SESSION_RATE_LIMIT_MULTIPLIER;
                let sessionTimestamps = sessionRequests.get(sessionKey);
                if (!sessionTimestamps) {
                    sessionTimestamps = [];
                    sessionRequests.set(sessionKey, sessionTimestamps);
                }
                const sessionCount = filterTimestampsInPlace(sessionTimestamps, windowStart);

                if (sessionCount >= sessionLimit) {
                    blockedRequests++;
                    eventBlocked.set(eventName, (eventBlocked.get(eventName) || 0) + 1);
                    incrementCounter(METRIC_NAMES.RATE_LIMIT_HITS, 1, { layer: 'session' });
                    logger.warn(
                        `Session rate limit exceeded: ${socket.sessionId} for event ${eventName} (${sessionCount} requests)`
                    );
                    return next(new Error('Rate limit exceeded'));
                }

                sessionTimestamps.push(now);
            }

            // === Per-IP rate limiting (with higher threshold) ===
            const ipLimit = limit.max * IP_RATE_LIMIT_MULTIPLIER;
            let ipTimestamps = ipRequests.get(ipKey);
            if (!ipTimestamps) {
                ipTimestamps = [];
                ipRequests.set(ipKey, ipTimestamps);
            }
            const ipCount = filterTimestampsInPlace(ipTimestamps, windowStart);

            if (ipCount >= ipLimit) {
                blockedRequests++;
                blockedByIP++;
                eventBlocked.set(eventName, (eventBlocked.get(eventName) || 0) + 1);
                incrementCounter(METRIC_NAMES.RATE_LIMIT_HITS, 1, { layer: 'ip' });
                logger.warn(`IP rate limit exceeded: ${clientIP} for event ${eventName} (${ipCount} requests)`);
                return next(new Error('IP rate limit exceeded'));
            }

            socketTimestamps.push(now);
            ipTimestamps.push(now);
            globalTimestamps.push(now);

            incrementCounter(METRIC_NAMES.WEBSOCKET_EVENTS, 1, { event: eventName });
            next();
        };
    };

    const cleanupSocket = (socketId: string): void => {
        const keys = socketKeyIndex.get(socketId);
        if (keys && keys.size > 0) {
            for (const key of keys) {
                socketRequests.delete(key);
            }
            logger.info(`Cleaned up ${keys.size} rate limit entries for socket ${socketId}`);
            socketKeyIndex.delete(socketId);
        }
    };

    const performLRUEviction = (): number => {
        const totalEntries = socketRequests.size + sessionRequests.size + ipRequests.size + globalIPRequests.size;
        if (totalEntries <= MAX_TRACKED_ENTRIES) {
            return 0;
        }

        const entriesToRemove = Math.ceil(totalEntries * LRU_EVICTION_PERCENTAGE);
        let removed = 0;

        const allEntries: LRUEntry[] = [];

        for (const [key, timestamps] of socketRequests.entries()) {
            const lastTs = timestamps[timestamps.length - 1];
            const lastActivity = timestamps.length > 0 && lastTs !== undefined ? lastTs : 0;
            allEntries.push({ key, map: 'socket', lastActivity });
        }

        for (const [key, timestamps] of sessionRequests.entries()) {
            const lastTs = timestamps[timestamps.length - 1];
            const lastActivity = timestamps.length > 0 && lastTs !== undefined ? lastTs : 0;
            allEntries.push({ key, map: 'session', lastActivity });
        }

        for (const [key, timestamps] of ipRequests.entries()) {
            const lastTs = timestamps[timestamps.length - 1];
            const lastActivity = timestamps.length > 0 && lastTs !== undefined ? lastTs : 0;
            allEntries.push({ key, map: 'ip', lastActivity });
        }

        for (const [key, timestamps] of globalIPRequests.entries()) {
            const lastTs = timestamps[timestamps.length - 1];
            const lastActivity = timestamps.length > 0 && lastTs !== undefined ? lastTs : 0;
            allEntries.push({ key, map: 'global_ip', lastActivity });
        }

        allEntries.sort((a, b) => a.lastActivity - b.lastActivity);
        for (let i = 0; i < entriesToRemove && i < allEntries.length; i++) {
            const entry = allEntries[i] as LRUEntry;
            if (entry.map === 'socket') {
                socketRequests.delete(entry.key);
            } else if (entry.map === 'session') {
                sessionRequests.delete(entry.key);
            } else if (entry.map === 'ip') {
                ipRequests.delete(entry.key);
            } else {
                globalIPRequests.delete(entry.key);
            }
            removed++;
        }

        if (removed > 0) {
            logger.info(
                `LRU eviction: removed ${removed} oldest rate limit entries (was ${totalEntries}, now ${totalEntries - removed})`
            );
        }

        return removed;
    };

    const cleanupStale = (): void => {
        try {
            const now = Date.now();
            const windows = Object.values(limits)
                .map((l) => (l && typeof l.window === 'number' ? l.window : 0))
                .filter((w) => w > 0);
            const maxWindow = windows.length > 0 ? Math.max(...windows) : 60000;
            const windowStart = now - maxWindow;

            let cleanedSocket = 0;
            let cleanedSession = 0;
            let cleanedIP = 0;

            for (const [key, timestamps] of socketRequests.entries()) {
                const newLength = filterTimestampsInPlace(timestamps, windowStart);
                if (newLength === 0) {
                    socketRequests.delete(key);
                    const socketId = key.split(':')[0];
                    if (socketId) {
                        const indexSet = socketKeyIndex.get(socketId);
                        if (indexSet) {
                            indexSet.delete(key);
                            if (indexSet.size === 0) {
                                socketKeyIndex.delete(socketId);
                            }
                        }
                    }
                    cleanedSocket++;
                }
            }

            // Session entries are tracked per (sessionId, event). A session can
            // outlive its socket (reconnection), so — like IP entries — these are
            // reclaimed by stale-timeout/LRU rather than on socket disconnect.
            for (const [key, timestamps] of sessionRequests.entries()) {
                const newLength = filterTimestampsInPlace(timestamps, windowStart);
                if (newLength === 0) {
                    sessionRequests.delete(key);
                    cleanedSession++;
                }
            }

            for (const [key, timestamps] of ipRequests.entries()) {
                const newLength = filterTimestampsInPlace(timestamps, windowStart);
                if (newLength === 0) {
                    ipRequests.delete(key);
                    cleanedIP++;
                }
            }

            // Clean up global IP tracking
            const globalWindowStart = now - GLOBAL_IP_RATE_LIMIT_WINDOW_MS;
            for (const [key, timestamps] of globalIPRequests.entries()) {
                const newLength = filterTimestampsInPlace(timestamps, globalWindowStart);
                if (newLength === 0) {
                    globalIPRequests.delete(key);
                }
            }

            if (cleanedSocket > 0 || cleanedSession > 0 || cleanedIP > 0) {
                logger.info(
                    `Cleaned up ${cleanedSocket} socket, ${cleanedSession} session and ${cleanedIP} IP rate limit entries`
                );
            }

            performLRUEviction();

            // Clean up metrics sets periodically to prevent unbounded growth
            const timeSinceLastMetricsCleanup = now - lastMetricsCleanup;
            const metricsCleanupInterval = 5 * 60 * 1000;

            if (timeSinceLastMetricsCleanup >= metricsCleanupInterval) {
                let metricsCleanedUp = false;

                if (uniqueSockets.size >= METRICS_CLEANUP_THRESHOLD) {
                    const activeSockets = new Set<string>();
                    for (const socketId of socketKeyIndex.keys()) {
                        if (uniqueSockets.has(socketId)) {
                            activeSockets.add(socketId);
                        }
                    }
                    const oldSize = uniqueSockets.size;
                    uniqueSockets.clear();
                    for (const socketId of activeSockets) {
                        uniqueSockets.add(socketId);
                    }
                    logger.info(`Metrics cleanup: uniqueSockets reduced from ${oldSize} to ${uniqueSockets.size}`);
                    metricsCleanedUp = true;
                }

                if (uniqueIPs.size >= METRICS_CLEANUP_THRESHOLD) {
                    const activeIPs = new Set<string>();
                    for (const key of ipRequests.keys()) {
                        const parts = key.split(':');
                        if (parts.length >= 2) {
                            const ip = parts[1];
                            if (ip && uniqueIPs.has(ip)) {
                                activeIPs.add(ip);
                            }
                        }
                    }
                    const oldSize = uniqueIPs.size;
                    uniqueIPs.clear();
                    for (const ip of activeIPs) {
                        uniqueIPs.add(ip);
                    }
                    logger.info(`Metrics cleanup: uniqueIPs reduced from ${oldSize} to ${uniqueIPs.size}`);
                    metricsCleanedUp = true;
                }

                if (metricsCleanedUp) {
                    lastMetricsCleanup = now;
                }
            }
        } catch (error) {
            logger.error('Error during rate limit cleanup:', error);
        }
    };

    const getSize = (): number => socketRequests.size + sessionRequests.size + ipRequests.size + globalIPRequests.size;

    const getMetrics = (): RateLimiterMetrics => {
        const uptimeMs = Date.now() - startTime;
        const uptimeMinutes = uptimeMs / 60000;
        const topRequestedEvents: EventStats[] = [...eventRequests.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([event, count]) => ({ event, count }));

        const topBlockedEvents: EventStats[] = [...eventBlocked.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([event, count]) => ({ event, count }));

        return {
            totalRequests,
            blockedRequests,
            blockedByIP,
            blockRate: totalRequests > 0 ? `${((blockedRequests / totalRequests) * 100).toFixed(1)}%` : '0%',
            uniqueSockets: uniqueSockets.size,
            uniqueIPs: uniqueIPs.size,
            activeSocketEntries: socketRequests.size,
            activeIPEntries: ipRequests.size,
            requestsPerMinute: uptimeMinutes > 0 ? Math.round(totalRequests / uptimeMinutes) : 0,
            topRequestedEvents,
            topBlockedEvents,
            uptimeMinutes: Math.round(uptimeMinutes * 10) / 10,
        };
    };

    const resetMetrics = (): void => {
        totalRequests = 0;
        blockedRequests = 0;
        blockedByIP = 0;
        uniqueSockets.clear();
        uniqueIPs.clear();
        eventRequests.clear();
        eventBlocked.clear();
    };

    return {
        getLimiter,
        cleanupSocket,
        cleanupStale,
        performLRUEviction,
        getSize,
        getMetrics,
        resetMetrics,
    };
}

export { apiLimiter, strictLimiter, createSocketRateLimiter };
