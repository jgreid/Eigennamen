import type { Request, Response, NextFunction, Application, Express } from 'express';
import type { Server as SocketServer } from 'socket.io';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import path from 'path';
import { existsSync, readFileSync, watch } from 'fs';

import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { apiLimiter, strictLimiter } from './middleware/rateLimit';
import { csrfProtection } from './middleware/csrf';
import { requestTiming } from './middleware/timing';
import routes from './routes';
import adminRoutes, { basicAuth } from './routes/adminRoutes';
import healthRoutes from './routes/healthRoutes';
import logger from './utils/logger';
import { setupSwagger } from './config/swagger';
import { getAllMetrics, setGauge, METRIC_NAMES } from './utils/metrics';
import { SOCKET } from './config/constants';
import { isProduction, parseCorsOrigins, shouldTrustProxy } from './config/env';

// The single source-of-truth entry document, a real file under server/public/.
const INDEX_HTML = path.join(__dirname, '../public/index.html');

/**
 * Entry document, read once at startup and served from memory. Keeping the route
 * handlers free of per-request filesystem access avoids a DoS vector (and the
 * corresponding CodeQL "missing rate limiting" finding). In production index.html
 * is static at runtime; in development the watcher below refreshes the cache when a
 * rebuild rewrites it (e.g. an SRI-hash change), so the page never goes stale.
 */
let INDEX_HTML_CONTENT = '';
function loadIndexHtml(): void {
    try {
        INDEX_HTML_CONTENT = readFileSync(INDEX_HTML, 'utf8');
    } catch (err) {
        logger.error(`Failed to read index.html at ${INDEX_HTML}`, {
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
// Loaded at startup when the file is there (always, for the Node server). The
// Cloudflare game server has no public/ directory, and its Worker serves the
// page itself, so it never reaches indexHtml(); were it to, the read is retried
// (and its failure logged) at first use instead of at every object start.
if (existsSync(INDEX_HTML)) loadIndexHtml();
function indexHtml(): string {
    if (!INDEX_HTML_CONTENT) loadIndexHtml();
    return INDEX_HTML_CONTENT;
}

// Dev-only hot-reload: refresh the cached document when index.html changes on disk.
// Skipped in production (static at runtime) and under tests (NODE_ENV=test) so the
// suite never leaks file-watch handles. persistent:false keeps it from holding the
// event loop open on its own.
if (!isProduction() && process.env.NODE_ENV !== 'test') {
    try {
        watch(INDEX_HTML, { persistent: false }, () => loadIndexHtml());
    } catch {
        // File watching unsupported here — keep the startup snapshot.
    }
}

/**
 * Extended Express Application with custom properties
 */
interface ExtendedApp extends Application {
    updateSocketCount: (delta: number) => void;
}

/**
 * Socket count result
 */
interface SocketCountResult {
    count: number;
    cached: boolean;
    stale?: boolean;
}

/**
 * Rate limiter with metrics
 */
interface RateLimiterWithMetrics {
    getMetrics: () => Record<string, unknown>;
}

const app: ExtendedApp = express() as unknown as ExtendedApp;

// Trust proxy only when a real reverse proxy is actually there — explicitly
// configured (TRUST_PROXY) or auto-detected on a known platform (Fly.io,
// Heroku). NOT based on NODE_ENV alone: a self-hosted production deployment
// with no proxy in front would otherwise let a client spoof X-Forwarded-For
// and bypass IP-based rate limits. Same source of truth the Socket.io IP
// resolver uses (middleware/auth/clientIP.ts), so the two can't drift apart.
if (shouldTrustProxy()) {
    app.set('trust proxy', 1);
    logger.info('Trust proxy enabled (explicit TRUST_PROXY or detected platform)');
}

// Cached socket count for fast health checks
let cachedSocketCount = 0;
let lastSocketCountUpdate = 0;

/**
 * Get cached socket count (updated on connect/disconnect)
 * Falls back to io.fetchSockets() if cache is stale
 */
async function getCachedSocketCount(io: SocketServer, forceRefresh = false): Promise<SocketCountResult> {
    const now = Date.now();

    // Return cached value if fresh
    if (!forceRefresh && now - lastSocketCountUpdate < SOCKET.SOCKET_COUNT_CACHE_MS) {
        return { count: cachedSocketCount, cached: true };
    }

    // Refresh cache with timeout protection
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        const socketCountPromise = io.fetchSockets().then((s: unknown[]) => s.length);
        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('Socket count timeout')), SOCKET.SOCKET_COUNT_TIMEOUT_MS);
        });

        cachedSocketCount = await Promise.race([socketCountPromise, timeoutPromise]);
        lastSocketCountUpdate = now;
        setGauge(METRIC_NAMES.SOCKET_CONNECTIONS, cachedSocketCount);
        return { count: cachedSocketCount, cached: false };
    } catch {
        // Return stale cache on error
        return { count: cachedSocketCount, cached: true, stale: true };
    } finally {
        // Clear the timeout to prevent timer leak when socketCountPromise wins the race
        if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
        }
    }
}

/**
 * Update socket count on connection change (called from socket/index.ts)
 */
function updateSocketCount(delta: number): void {
    cachedSocketCount = Math.max(0, cachedSocketCount + delta);
    lastSocketCountUpdate = Date.now();
    setGauge(METRIC_NAMES.SOCKET_CONNECTIONS, cachedSocketCount);
}

// Export for socket module to use
app.updateSocketCount = updateSocketCount;

// CORS configuration — uses shared parser for consistency across app/socket/csrf
const corsOrigins = parseCorsOrigins();

// Block wildcard CORS in production - this is a security risk
if (isProduction() && corsOrigins === true) {
    logger.error('FATAL: CORS_ORIGIN cannot be wildcard (*) in production.');
    logger.error('Set CORS_ORIGIN to your domain(s), e.g., CORS_ORIGIN=https://yourdomain.com');
    process.exit(1);
}

/**
 * Strict CORS origin check. Because credentials (cookies/JWT) are enabled, we must
 * never echo back an arbitrary Origin. When CORS_ORIGIN is configured (always the
 * case in production — a wildcard exits above), only those exact origins are
 * allowed; requests with no Origin header (same-origin, curl, server-to-server)
 * pass through. The reflect-any path is reachable only in non-production dev.
 */
function corsOriginCheck(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void): void {
    if (!origin) return callback(null, true);
    if (corsOrigins === true) return callback(null, true); // dev only (prod blocked above)
    return callback(null, corsOrigins.includes(origin));
}

// Security middleware with enhanced CSP
app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"], // All scripts loaded from external files
                styleSrc: ["'self'"],
                imgSrc: ["'self'", 'data:', 'blob:'],
                // WebSocket connections. The client only ever connects to its OWN
                // origin (Socket.io uses window.location), and same-origin wss:// is
                // already covered by 'self' — so the bare `wss:`/`ws:` schemes (which
                // allowed a socket to ANY host, an exfiltration channel for injected
                // script) are dropped in production. Dev keeps them for cross-port
                // localhost flexibility; plaintext `ws:` never ships to production. (N36)
                connectSrc: isProduction() ? ["'self'"] : ["'self'", 'wss:', 'ws:'],
                fontSrc: ["'self'"],
                objectSrc: ["'none'"],
                mediaSrc: ["'self'"],
                frameSrc: ["'none'"],
                // Additional security directives
                baseUri: ["'self'"], // Prevent base tag hijacking
                formAction: ["'self'"], // Control form submissions
                frameAncestors: ["'none'"], // Prevent clickjacking (defense in depth)
                workerSrc: ["'self'", 'blob:'], // Service worker support
                manifestSrc: ["'self'"], // PWA manifest
                upgradeInsecureRequests: isProduction() ? [] : null,
                ...(isProduction() && { reportUri: ['/api/csp-report'] }),
            },
        },
        crossOriginEmbedderPolicy: false, // Required for some game assets
        crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
        // Additional security headers
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        dnsPrefetchControl: { allow: false },
        permittedCrossDomainPolicies: { permittedPolicies: 'none' },
        // HSTS: Enforce HTTPS in production (1 year, include subdomains)
        strictTransportSecurity: isProduction()
            ? {
                  maxAge: 31536000,
                  includeSubDomains: true,
                  preload: true,
              }
            : false,
    })
);

// Permissions-Policy: disable browser features not needed by the game
app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
});

app.use(
    cors({
        origin: corsOriginCheck,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        // X-Session-Id: required by GET /api/replays (routes/replayRoutes.ts); without it
        // cross-origin replay fetches fail CORS preflight (R16).
        allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Requested-With', 'X-Session-Id'],
    })
);

// Compression
app.use(compression());

// Request timing middleware
app.use(requestTiming);

// Body parsing with size limits to prevent memory exhaustion attacks
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Rate limiting for API routes
app.use('/api', apiLimiter);

// CSP violation reporting endpoint (must be before CSRF to accept browser-generated reports)
app.post(
    '/api/csp-report',
    express.json({ type: 'application/csp-report', limit: '10kb' }),
    (req: Request, res: Response) => {
        const report = (req.body as Record<string, unknown>)?.['csp-report'] ?? req.body;
        logger.warn('CSP violation', {
            blockedUri: (report as Record<string, unknown>)?.['blocked-uri'],
            violatedDirective: (report as Record<string, unknown>)?.['violated-directive'],
            documentUri: (report as Record<string, unknown>)?.['document-uri'],
        });
        res.status(204).end();
    }
);

// CSRF protection for state-changing API routes
app.use('/api', csrfProtection);

// API routes
app.use('/api', routes);

// CSRF protection for admin API routes (state-changing operations)
app.use('/admin/api', csrfProtection);

// Admin dashboard routes (protected by basic auth)
app.use('/admin', adminRoutes);

// Service workers must never be HTTP-cached so browser always checks for updates
app.get('/service-worker.js', (_req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    next();
});

// HTML files must not be long-cached so that cache-busted asset references
// take effect immediately after deploys.
app.get('{/*path}.html', (_req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-cache');
    next();
});
app.get('/', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml());
});
// Explicit /index.html route so the in-memory document is served (with no-cache)
// rather than letting express.static serve the file from disk.
app.get('/index.html', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml());
});

// The admin dashboard is served only by the guarded /admin route. Without this,
// express.static served public/admin.html to anyone (R3); the API behind it was
// guarded, but the shell itself should not be public either.
app.get('/admin.html', (_req: Request, res: Response) => {
    res.redirect(302, '/admin');
});

// Serve static files (the game client) with caching headers
app.use(
    express.static(path.join(__dirname, '../public'), {
        maxAge: isProduction() ? '1d' : 0,
        etag: true,
        lastModified: true,
    })
);

// Health check routes (readiness, liveness, metrics)
// Mounted before static files so /health/* is handled by the router.
// The metrics routes carry strictLimiter themselves (R2, R80): they verify
// ADMIN_PASSWORD with a full scrypt derivation per request, and the router is
// ALSO mounted at /api/health, where an app-level '/health/metrics' limiter
// never applied. The /health, /ready, /live probes stay unthrottled for load
// balancers.
app.use('/health', healthRoutes);

// OpenAPI/Swagger documentation (accessible at /api-docs)
// In production, gate behind admin auth to prevent API reconnaissance —
// rate-limited first for the same reason as /health/metrics (R2).
if (isProduction()) {
    app.use('/api-docs', strictLimiter, basicAuth);
}
setupSwagger(app as unknown as Express);

// Metrics response interface
interface MetricsResponse {
    timestamp: string;
    process: {
        uptime: number;
        memory?: NodeJS.MemoryUsage;
        cpu?: NodeJS.CpuUsage;
    };
    instance?: {
        flyAllocId?: string;
        flyRegion?: string;
    };
    socketio?: {
        status: string;
        connections?: number;
        cached?: boolean;
        note?: string;
        error?: string;
    };
    application?: Record<string, unknown> | { status: string; error: string };
    rateLimits?: {
        http?: Record<string, unknown>;
        socket: Record<string, unknown> | { status: string };
    };
}

// Metrics endpoint with rate limit visibility and application metrics
// Rate limited to prevent abuse (metrics can be expensive to compute)
// Require admin auth in production to prevent reconnaissance
const metricsMiddleware = isProduction() ? [strictLimiter, basicAuth] : [strictLimiter];
app.get('/metrics', ...metricsMiddleware, async (_req: Request, res: Response) => {
    const metricsData: MetricsResponse = {
        timestamp: new Date().toISOString(),
        process: isProduction()
            ? { uptime: process.uptime() }
            : { uptime: process.uptime(), memory: process.memoryUsage(), cpu: process.cpuUsage() },
    };

    // Add Fly.io instance info if available (region only in production; full details in dev)
    if (process.env.FLY_ALLOC_ID) {
        metricsData.instance = isProduction()
            ? { flyRegion: process.env.FLY_REGION }
            : { flyAllocId: process.env.FLY_ALLOC_ID, flyRegion: process.env.FLY_REGION };
    }

    // Add socket.io stats with cached count
    try {
        const io = app.get('io') as SocketServer | undefined;
        if (io) {
            const { count, cached, stale } = await getCachedSocketCount(io);
            metricsData.socketio = {
                status: 'ok',
                connections: count,
                cached,
                ...(stale && { note: 'Count may be stale' }),
            };
        }
    } catch (error) {
        logger.warn('Failed to fetch socket stats for metrics:', (error as Error).message);
        metricsData.socketio = {
            status: 'error',
            error: 'Failed to fetch socket stats',
        };
    }

    // Add application metrics (counters, gauges, histograms)
    try {
        const appMetrics = getAllMetrics();
        metricsData.application = appMetrics as unknown as Record<string, unknown>;
    } catch (error) {
        logger.warn('Failed to fetch application metrics:', (error as Error).message);
        metricsData.application = {
            status: 'error',
            error: 'Failed to fetch application metrics',
        };
    }

    // Add rate limit metrics
    try {
        const socketRateLimiter = app.get('socketRateLimiter') as RateLimiterWithMetrics | undefined;
        metricsData.rateLimits = {
            socket: socketRateLimiter ? socketRateLimiter.getMetrics() : { status: 'not initialized' },
        };
    } catch (error) {
        logger.warn('Failed to fetch rate limit metrics:', (error as Error).message);
        metricsData.rateLimits = { socket: {} };
    }

    res.json(metricsData);
});

// Serve the game for any non-API route (SPA support)
// no-cache ensures browsers always revalidate after deploys so cache-busted
// asset references (e.g. socket-client.js?v=7) take effect immediately.
const RESERVED_PATH_PREFIXES = ['/api', '/socket.io', '/health', '/metrics', '/api-docs', '/admin'];
app.get('/{*splat}', (req: Request, res: Response, next: NextFunction) => {
    if (RESERVED_PATH_PREFIXES.some((prefix) => req.path.startsWith(prefix))) {
        return next();
    }
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml());
});

// Error handling
app.use(notFoundHandler);
app.use(errorHandler);

export default app;

// CommonJS compat
module.exports = app;
module.exports.default = app;
