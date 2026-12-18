/**
 * Tests for Express Application (app.js)
 */

const request = require('supertest');

// Mock dependencies before requiring app
jest.mock('../../utils/logger', () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

jest.mock('../../utils/metrics', () => ({
    getAllMetrics: jest.fn(() => ({ counters: {}, gauges: {}, histograms: {} })),
    setGauge: jest.fn(),
    incrementCounter: jest.fn(),
    METRIC_NAMES: {
        SOCKET_CONNECTIONS: 'socket_connections',
        PLAYER_KICKS: 'player_kicks_total',
        BROADCASTS_SENT: 'broadcasts_sent_total',
        RECONNECTIONS: 'reconnections_total',
        GAMES_STARTED: 'games_started',
        GAMES_COMPLETED: 'games_completed',
        CARDS_REVEALED: 'cards_revealed',
        CLUES_GIVEN: 'clues_given',
        ROOMS_CREATED: 'rooms_created',
        ROOMS_JOINED: 'rooms_joined',
        ERRORS: 'errors',
        RATE_LIMIT_HITS: 'rate_limit_hits',
        HTTP_REQUESTS: 'http_requests_total',
        WEBSOCKET_EVENTS: 'websocket_events_total',
        ACTIVE_ROOMS: 'active_rooms',
        ACTIVE_PLAYERS: 'active_players',
        ACTIVE_GAMES: 'active_games',
        ACTIVE_TIMERS: 'active_timers',
        SPECTATORS: 'spectators_total',
        MEMORY_HEAP_USED: 'memory_heap_used_bytes',
        MEMORY_HEAP_TOTAL: 'memory_heap_total_bytes',
        MEMORY_RSS: 'memory_rss_bytes',
        EVENT_LOOP_LAG: 'event_loop_lag_ms',
        OPERATION_LATENCY: 'operation_latency_ms',
        REDIS_LATENCY: 'redis_latency_ms',
        GAME_DURATION: 'game_duration_seconds',
        TURN_DURATION: 'turn_duration_seconds',
        SOCKET_EVENT_LATENCY: 'socket_event_latency_ms',
        HTTP_REQUEST_DURATION: 'http_request_duration_ms',
        WEBSOCKET_MESSAGE_SIZE: 'websocket_message_size_bytes',
    },
}));

jest.mock('../../utils/correlationId', () => ({
    getCorrelationId: jest.fn(() => 'test-correlation-id'),
    correlationMiddleware: (req, res, next) => next(),
}));

jest.mock('../../socket/rateLimitHandler', () => ({}));

const mockStrictLimiter = jest.fn((req, res, next) => next());
jest.mock('../../middleware/rateLimit', () => ({
    apiLimiter: (req, res, next) => next(),
    strictLimiter: (req, res, next) => mockStrictLimiter(req, res, next),
}));

jest.mock('../../middleware/csrf', () => ({
    csrfProtection: (req, res, next) => next(),
}));

jest.mock('../../config/redis', () => ({
    isRedisHealthy: jest.fn(() => Promise.resolve(true)),
    isUsingMemoryMode: jest.fn(() => true),
    getRedis: jest.fn(),
    getRedisMemoryInfo: jest.fn(() =>
        Promise.resolve({
            used_memory_human: '1M',
            maxmemory_human: '100M',
            memory_usage_percent: 1,
            alert: null,
        })
    ),
}));

jest.mock('../../utils/pubSubHealth', () => ({
    getHealth: jest.fn(() => ({
        isHealthy: true,
        consecutiveFailures: 0,
        totalPublishes: 0,
        totalFailures: 0,
        failureRate: '0%',
        lastError: null,
    })),
}));

jest.mock('../../utils/timeout', () => ({
    ...jest.requireActual('../../utils/timeout'),
    withTimeout: jest.fn((promise) => promise),
}));

// Store original env
const originalEnv = process.env.NODE_ENV;

describe('Express Application', () => {
    let app;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.resetModules();

        // Ensure we're not in production for CORS check
        process.env.NODE_ENV = 'test';
        process.env.CORS_ORIGIN = 'http://localhost:3000';

        app = require('../../app');
    });

    afterEach(() => {
        process.env.NODE_ENV = originalEnv;
    });

    describe('GET /health', () => {
        it('should return 200 with health status', async () => {
            const response = await request(app).get('/health');

            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({
                status: 'ok',
                timestamp: expect.any(String),
                uptime: expect.any(Number),
            });
        });

        it('should include valid ISO timestamp', async () => {
            const response = await request(app).get('/health');

            const timestamp = new Date(response.body.timestamp);
            expect(timestamp.toISOString()).toBe(response.body.timestamp);
        });

        it('should include positive uptime', async () => {
            const response = await request(app).get('/health');

            expect(response.body.uptime).toBeGreaterThanOrEqual(0);
        });
    });

    describe('GET /health/live', () => {
        it('should return 200 with live status', async () => {
            const response = await request(app).get('/health/live');

            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({
                status: 'live',
                timestamp: expect.any(String),
            });
        });

        it('should include valid ISO timestamp', async () => {
            const response = await request(app).get('/health/live');

            const timestamp = new Date(response.body.timestamp);
            expect(timestamp.toISOString()).toBe(response.body.timestamp);
        });
    });

    describe('GET /health/ready', () => {
        it('should return 200 with ready status and health checks', async () => {
            const response = await request(app).get('/health/ready');

            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({
                status: expect.any(String),
                timestamp: expect.any(String),
                checks: expect.any(Object),
            });
        });

        it('should include valid ISO timestamp', async () => {
            const response = await request(app).get('/health/ready');

            const timestamp = new Date(response.body.timestamp);
            expect(timestamp.toISOString()).toBe(response.body.timestamp);
        });

        it('should include redis health check', async () => {
            const response = await request(app).get('/health/ready');

            expect(response.body.checks).toHaveProperty('redis');
            expect(response.body.checks.redis).toMatchObject({
                healthy: expect.any(Boolean),
                mode: expect.any(String),
            });
        });

        it('should include pubsub health check', async () => {
            const response = await request(app).get('/health/ready');

            expect(response.body.checks).toHaveProperty('pubsub');
            expect(response.body.checks.pubsub).toMatchObject({
                healthy: expect.any(Boolean),
                status: expect.any(String),
            });
        });

        it('should return ready status when all checks pass', async () => {
            const response = await request(app).get('/health/ready');

            expect(response.body.status).toBe('ready');
            expect(response.body.checks.redis.healthy).toBe(true);
            expect(response.body.checks.pubsub.healthy).toBe(true);
        });

        it('should include memory and inMemory stats but not uptime or database fields', async () => {
            const response = await request(app).get('/health/ready');

            // Sprint 5.3: memory and inMemory stats are now included
            expect(response.body).toHaveProperty('memory');
            expect(response.body.memory).toHaveProperty('heapUsedMB');
            expect(response.body.memory).toHaveProperty('rssMB');
            expect(response.body).toHaveProperty('inMemory');
            expect(response.body.inMemory).toHaveProperty('activeTimers');

            expect(response.body).toHaveProperty('uptime');
            expect(response.body.checks).not.toHaveProperty('database');
            expect(response.body.checks).not.toHaveProperty('storage');
            expect(response.body.checks).not.toHaveProperty('socketio');
        });
    });

    describe('GET /metrics', () => {
        it('should return 200 with metrics data', async () => {
            const response = await request(app).get('/metrics');

            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({
                timestamp: expect.any(String),
                process: expect.any(Object),
            });
        });

        it('should include process metrics', async () => {
            const response = await request(app).get('/metrics');

            expect(response.body.process).toMatchObject({
                uptime: expect.any(Number),
                memory: expect.any(Object),
                cpu: expect.any(Object),
            });
        });

        it('should include rate limit metrics', async () => {
            const response = await request(app).get('/metrics');

            expect(response.body).toHaveProperty('rateLimits');
            expect(response.body.rateLimits).toMatchObject({
                socket: expect.any(Object),
            });
        });

        it('should include application metrics', async () => {
            const response = await request(app).get('/metrics');

            expect(response.body).toHaveProperty('application');
        });

        it('should include socketio metrics when configured', async () => {
            const mockIo = {
                fetchSockets: jest.fn(() => Promise.resolve([{}, {}, {}])),
            };
            app.set('io', mockIo);

            const response = await request(app).get('/metrics');

            expect(response.body.socketio).toMatchObject({
                status: 'ok',
                connections: expect.any(Number),
            });
        });
    });

    describe('Security Headers', () => {
        it('should include security headers via helmet', async () => {
            const response = await request(app).get('/health');

            // Helmet sets various security headers
            expect(response.headers).toHaveProperty('x-content-type-options');
            expect(response.headers['x-content-type-options']).toBe('nosniff');
        });
    });

    describe('rate limiting on admin-password-guarded endpoints (R2)', () => {
        beforeEach(() => {
            mockStrictLimiter.mockImplementation((req, res, next) => next());
        });
        afterEach(() => {
            // jest.fn implementations survive clearMocks/restoreMocks — put the
            // pass-through back so later suites' /metrics requests aren't 429'd.
            mockStrictLimiter.mockImplementation((req, res, next) => next());
        });

        it('routes /health/metrics and /health/metrics/prometheus through strictLimiter', async () => {
            await request(app).get('/health/metrics');
            expect(mockStrictLimiter).toHaveBeenCalledTimes(1);
            await request(app).get('/health/metrics/prometheus');
            expect(mockStrictLimiter).toHaveBeenCalledTimes(2);
        });

        it('also throttles the same routes under the /api/health mount (R80)', async () => {
            // routes/index.ts mounts healthRoutes at /api/health too; the old
            // app-level '/health/metrics' limiter never covered that path.
            await request(app).get('/api/health/metrics');
            expect(mockStrictLimiter).toHaveBeenCalledTimes(1);
            await request(app).get('/api/health/metrics/prometheus');
            expect(mockStrictLimiter).toHaveBeenCalledTimes(2);
        });

        it('leaves the load-balancer probes unthrottled', async () => {
            await request(app).get('/health');
            await request(app).get('/health/ready');
            await request(app).get('/health/live');
            await request(app).get('/api/health/ready');
            expect(mockStrictLimiter).not.toHaveBeenCalled();
        });

        it('rejects when the limiter says so, before any password work', async () => {
            mockStrictLimiter.mockImplementation((req, res) =>
                res.status(429).json({ error: { code: 'RATE_LIMITED' } })
            );
            const response = await request(app).get('/health/metrics').set('Authorization', 'Basic eDp5');
            expect(response.status).toBe(429);
        });
    });

    describe('CORS', () => {
        it('allows the X-Session-Id header on preflight (needed by GET /api/replays, R16)', async () => {
            const response = await request(app)
                .options('/api/replays/ROOM/00000000-0000-4000-8000-000000000000')
                .set('Origin', 'http://localhost:3000')
                .set('Access-Control-Request-Method', 'GET')
                .set('Access-Control-Request-Headers', 'X-Session-Id');

            expect([200, 204]).toContain(response.status);
            expect((response.headers['access-control-allow-headers'] || '').toLowerCase()).toContain('x-session-id');
        });

        it('should allow configured origin', async () => {
            const response = await request(app)
                .options('/api/rooms/TEST/exists')
                .set('Origin', 'http://localhost:3000');

            // CORS should allow the origin (no error)
            expect([200, 204]).toContain(response.status);
        });
    });

    describe('404 Handling', () => {
        it('should return 404 for unknown API routes', async () => {
            const response = await request(app).get('/api/nonexistent');

            expect(response.status).toBe(404);
        });
    });

    describe('Static Files', () => {
        it('should serve static files from public directory', async () => {
            // The index.html should be served for non-API routes
            const response = await request(app).get('/');

            // Should either return 200 with HTML or 404 if public/index.html doesn't exist in test
            expect([200, 404]).toContain(response.status);
        });

        // R3: the admin shell must only come from the guarded /admin route.
        it('does not serve admin.html statically; redirects to the guarded /admin', async () => {
            const response = await request(app).get('/admin.html');

            expect(response.status).toBe(302);
            expect(response.headers.location).toBe('/admin');
            expect(response.text).not.toContain('<html');
        });
    });

    describe('SPA Routing', () => {
        it('should not serve SPA for /api routes', async () => {
            const response = await request(app).get('/api/test');

            // Should go to API router, not SPA handler
            expect(response.status).toBe(404); // No such API route
        });

        it('should not serve SPA for /health routes', async () => {
            const response = await request(app).get('/health');

            expect(response.status).toBe(200);
            expect(response.body).toHaveProperty('status');
        });

        it('should not serve SPA for /metrics route', async () => {
            const response = await request(app).get('/metrics');

            expect(response.status).toBe(200);
            expect(response.body).toHaveProperty('timestamp');
        });
    });

    describe('API Documentation', () => {
        it('should serve Swagger UI at /api-docs', async () => {
            const response = await request(app).get('/api-docs/');

            expect(response.status).toBe(200);
            expect(response.text).toContain('swagger');
        });

        it('should serve OpenAPI spec at /api-docs.json', async () => {
            const response = await request(app).get('/api-docs.json');

            expect(response.status).toBe(200);
            expect(response.body).toHaveProperty('openapi');
            expect(response.body).toHaveProperty('info');
            expect(response.body.info.title).toBe('Eigennamen Online API');
        });

        it('should not serve SPA for /api-docs routes', async () => {
            const response = await request(app).get('/api-docs');

            // Should redirect to /api-docs/ (Swagger behavior)
            expect([200, 301, 302]).toContain(response.status);
        });
    });

    describe('updateSocketCount', () => {
        it('should expose updateSocketCount function', () => {
            expect(typeof app.updateSocketCount).toBe('function');
        });

        it('should update socket count with positive delta', () => {
            app.updateSocketCount(5);
            app.updateSocketCount(3);
            // No direct way to test the count, but we can verify it doesn't throw
        });

        it('should not go negative', () => {
            app.updateSocketCount(-1000); // Try to go very negative
            // Should not throw and should clamp to 0
        });
    });
});

describe('Express Application - Production Mode', () => {
    const originalExit = process.exit;

    beforeEach(() => {
        jest.resetModules();
        process.exit = jest.fn() as unknown as typeof process.exit;
    });

    afterEach(() => {
        process.exit = originalExit;
        process.env.NODE_ENV = 'test';
        delete process.env.CORS_ORIGIN;
    });

    it('should exit if CORS_ORIGIN is wildcard in production', () => {
        process.env.NODE_ENV = 'production';
        process.env.CORS_ORIGIN = '*';

        // This should call process.exit(1)
        try {
            require('../../app');
        } catch {
            // Expected - module may throw after process.exit is called
        }

        expect(process.exit).toHaveBeenCalledWith(1);
    });
});

describe('Express Application - Fly.io Environment', () => {
    const originalFlyAllocId = process.env.FLY_ALLOC_ID;
    const originalFlyRegion = process.env.FLY_REGION;

    beforeEach(() => {
        jest.resetModules();
        process.env.NODE_ENV = 'test';
        process.env.CORS_ORIGIN = 'http://localhost:3000';
        process.env.FLY_ALLOC_ID = 'test-alloc-id';
        process.env.FLY_REGION = 'iad';
    });

    afterEach(() => {
        if (originalFlyAllocId) {
            process.env.FLY_ALLOC_ID = originalFlyAllocId;
        } else {
            delete process.env.FLY_ALLOC_ID;
        }
        if (originalFlyRegion) {
            process.env.FLY_REGION = originalFlyRegion;
        } else {
            delete process.env.FLY_REGION;
        }
    });

    it('should include Fly.io instance info in /metrics', async () => {
        const app = require('../../app');
        const response = await request(app).get('/metrics');

        expect(response.body.instance).toMatchObject({
            flyAllocId: 'test-alloc-id',
            flyRegion: 'iad',
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};

describe('Express Application - no public/ at startup (Cloudflare game server)', () => {
    afterEach(() => {
        jest.dontMock('fs');
        jest.resetModules();
    });

    it('skips the startup read and reads index.html at first use instead', async () => {
        jest.resetModules();
        process.env.NODE_ENV = 'test';
        process.env.CORS_ORIGIN = 'http://localhost:3000';
        const realFs = jest.requireActual('fs');
        const isIndex = (p: unknown) => String(p).endsWith('index.html');
        const indexReads = jest.fn();
        jest.doMock('fs', () => ({
            ...realFs,
            existsSync: jest.fn((p: string) => (isIndex(p) ? false : realFs.existsSync(p))),
            readFileSync: jest.fn((p: string, ...rest: unknown[]) => {
                if (!isIndex(p)) return realFs.readFileSync(p, ...rest);
                indexReads();
                return '<!doctype html><title>late</title>';
            }),
        }));
        const logger = require('../../utils/logger');
        const app = require('../../app');

        expect(indexReads).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();

        const res = await request(app).get('/').expect(200);
        expect(res.text).toContain('<title>late</title>');
        expect(indexReads).toHaveBeenCalledTimes(1);
        await request(app).get('/index.html').expect(200);
        expect(indexReads).toHaveBeenCalledTimes(1);
    });
});
