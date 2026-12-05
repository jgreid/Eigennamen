/**
 * Tests for Rate Limit Middleware
 */

// Mock logger
jest.mock('../../utils/logger', () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

const { apiLimiter, strictLimiter, createSocketRateLimiter } = require('../../middleware/rateLimit');

describe('Rate Limit Middleware', () => {
    const mockLogger = require('../../utils/logger');

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('apiLimiter', () => {
        it('should be defined and be a function', () => {
            expect(apiLimiter).toBeDefined();
            expect(typeof apiLimiter).toBe('function');
        });
    });

    describe('strictLimiter', () => {
        it('should be defined and be a function', () => {
            expect(strictLimiter).toBeDefined();
            expect(typeof strictLimiter).toBe('function');
        });
    });

    describe('createSocketRateLimiter', () => {
        const limits = {
            'room:create': { max: 5, window: 60000 },
            'game:reveal': { max: 10, window: 1000 },
            'chat:message': { max: 20, window: 60000 },
        };

        let rateLimiter;

        beforeEach(() => {
            rateLimiter = createSocketRateLimiter(limits);
        });

        it('should return an object with required methods', () => {
            expect(typeof rateLimiter.getLimiter).toBe('function');
            expect(typeof rateLimiter.cleanupSocket).toBe('function');
            expect(typeof rateLimiter.cleanupStale).toBe('function');
            expect(typeof rateLimiter.performLRUEviction).toBe('function');
            expect(typeof rateLimiter.getSize).toBe('function');
            expect(typeof rateLimiter.getMetrics).toBe('function');
            expect(typeof rateLimiter.resetMetrics).toBe('function');
        });

        describe('getLimiter', () => {
            it('applies a conservative fail-closed default (not a pass-through) for unknown events (N37)', () => {
                // An event with no RATE_LIMITS entry used to bypass ALL throttling,
                // including the global-per-IP cap. It must now be limited by a
                // conservative default (5 per 5s) and warn once.
                const middleware = rateLimiter.getLimiter('unmapped:event');
                const mockSocket = { id: 'socket-unmapped', clientIP: '127.0.0.9' };
                const next = jest.fn();

                // First 5 pass, the 6th is blocked by the default limit.
                for (let i = 0; i < 6; i++) {
                    middleware(mockSocket, {}, next);
                }

                expect(next).toHaveBeenCalledWith(expect.any(Error));
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('No rate limit configured for socket event "unmapped:event"')
                );
            });

            it('warns only once per unmapped event, not on every call (N37)', () => {
                const middleware = rateLimiter.getLimiter('another:unmapped');
                const mockSocket = { id: 'socket-warnonce', clientIP: '127.0.0.10' };
                const next = jest.fn();

                middleware(mockSocket, {}, next);
                middleware(mockSocket, {}, next);
                middleware(mockSocket, {}, next);

                const unmappedWarnings = mockLogger.warn.mock.calls.filter(
                    (c) => typeof c[0] === 'string' && c[0].includes('another:unmapped')
                );
                expect(unmappedWarnings).toHaveLength(1);
            });

            it('should return rate limiting middleware for known events', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                expect(middleware).toBeDefined();
                expect(typeof middleware).toBe('function');
            });

            it('should allow requests within limit', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'socket-123',
                    clientIP: '127.0.0.1',
                };
                const next = jest.fn();

                // First request should pass
                middleware(mockSocket, {}, next);

                expect(next).toHaveBeenCalledWith();
                expect(next).not.toHaveBeenCalledWith(expect.any(Error));
            });

            it('should block requests exceeding limit', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'socket-456',
                    clientIP: '127.0.0.2',
                };
                const next = jest.fn();

                // Make 6 requests (limit is 5)
                for (let i = 0; i < 6; i++) {
                    middleware(mockSocket, {}, next);
                }

                // Last call should have been with error
                expect(next).toHaveBeenCalledWith(expect.any(Error));
                expect(mockLogger.warn).toHaveBeenCalled();
            });

            it('should get client IP from socket.clientIP', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'socket-789',
                    clientIP: '192.168.1.1',
                };
                const next = jest.fn();

                middleware(mockSocket, {}, next);

                expect(next).toHaveBeenCalledWith();
            });

            it('should get client IP from handshake if clientIP not set', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'socket-abc',
                    handshake: { address: '10.0.0.1' },
                };
                const next = jest.fn();

                middleware(mockSocket, {}, next);

                expect(next).toHaveBeenCalledWith();
            });

            it('should use "unknown" IP when no IP available', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'socket-def',
                };
                const next = jest.fn();

                middleware(mockSocket, {}, next);

                expect(next).toHaveBeenCalledWith();
            });
        });

        describe('cleanupSocket', () => {
            it('should remove rate limit entries for disconnected socket', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = {
                    id: 'cleanup-socket',
                    clientIP: '127.0.0.1',
                };
                const next = jest.fn();

                // Generate some rate limit entries
                middleware(mockSocket, {}, next);
                middleware(mockSocket, {}, next);

                const sizeBefore = rateLimiter.getSize();
                expect(sizeBefore).toBeGreaterThan(0);

                // Cleanup
                rateLimiter.cleanupSocket('cleanup-socket');

                // Should log cleanup
                expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('Cleaned up'));
            });

            it('should handle cleanup for non-existent socket', () => {
                // Should not throw
                expect(() => rateLimiter.cleanupSocket('non-existent-socket')).not.toThrow();
            });
        });

        describe('cleanupStale', () => {
            it('should remove stale entries', () => {
                // Should not throw
                expect(() => rateLimiter.cleanupStale()).not.toThrow();
            });

            it('should handle errors gracefully', () => {
                // cleanupStale has try-catch, should not throw
                expect(() => rateLimiter.cleanupStale()).not.toThrow();
            });
        });

        describe('performLRUEviction', () => {
            it('should return 0 when below threshold', () => {
                const removed = rateLimiter.performLRUEviction();
                expect(removed).toBe(0);
            });
        });

        describe('getSize', () => {
            it('should return total size of rate limit maps', () => {
                const size = rateLimiter.getSize();
                expect(typeof size).toBe('number');
                expect(size).toBeGreaterThanOrEqual(0);
            });
        });

        describe('getMetrics', () => {
            it('should return detailed metrics', () => {
                const metrics = rateLimiter.getMetrics();

                expect(metrics).toHaveProperty('totalRequests');
                expect(metrics).toHaveProperty('blockedRequests');
                expect(metrics).toHaveProperty('blockedByIP');
                expect(metrics).toHaveProperty('blockRate');
                expect(metrics).toHaveProperty('uniqueSockets');
                expect(metrics).toHaveProperty('uniqueIPs');
                expect(metrics).toHaveProperty('activeSocketEntries');
                expect(metrics).toHaveProperty('activeIPEntries');
                expect(metrics).toHaveProperty('requestsPerMinute');
                expect(metrics).toHaveProperty('topRequestedEvents');
                expect(metrics).toHaveProperty('topBlockedEvents');
                expect(metrics).toHaveProperty('uptimeMinutes');
            });

            it('should track requests by event', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = { id: 'metric-socket', clientIP: '127.0.0.1' };
                const next = jest.fn();

                middleware(mockSocket, {}, next);
                middleware(mockSocket, {}, next);

                const metrics = rateLimiter.getMetrics();
                expect(metrics.totalRequests).toBe(2);
            });
        });

        describe('resetMetrics', () => {
            it('should reset all metrics to zero', () => {
                const middleware = rateLimiter.getLimiter('room:create');
                const mockSocket = { id: 'reset-socket', clientIP: '127.0.0.1' };
                const next = jest.fn();

                // Generate some metrics
                middleware(mockSocket, {}, next);

                // Reset
                rateLimiter.resetMetrics();

                const metrics = rateLimiter.getMetrics();
                expect(metrics.totalRequests).toBe(0);
                expect(metrics.blockedRequests).toBe(0);
                expect(metrics.uniqueSockets).toBe(0);
            });
        });

        describe('IP Rate Limiting', () => {
            it('should block requests from same IP exceeding IP limit', () => {
                // IP limit is max * 5 = 25 for room:create
                const middleware = rateLimiter.getLimiter('room:create');
                const next = jest.fn();

                // Use multiple sockets from same IP
                for (let i = 0; i < 30; i++) {
                    const mockSocket = {
                        id: `ip-socket-${i}`,
                        clientIP: '192.168.1.100',
                    };
                    middleware(mockSocket, {}, next);
                }

                // Some calls should have been blocked due to IP limit
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('IP rate limit exceeded'));
            });

            // Distinct sockets from one IP, each sending once, so only the per-IP
            // layer can block. Returns how many of `n` calls were let through.
            const allowedFromOneIp = (createLimiter: typeof createSocketRateLimiter, n: number): number => {
                const limiter = createLimiter({ 'ev:x': { window: 60000, max: 2 } });
                const middleware = limiter.getLimiter('ev:x');
                let allowed = 0;
                for (let i = 0; i < n; i++) {
                    middleware({ id: `mult-socket-${i}`, clientIP: '10.0.0.9' }, {}, (err?: Error) => {
                        if (!err) allowed++;
                    });
                }
                return allowed;
            };

            const withMultiplier = (value: string | undefined): typeof createSocketRateLimiter => {
                const orig = process.env.SOCKET_IP_RATE_LIMIT_MULTIPLIER;
                if (value === undefined) delete process.env.SOCKET_IP_RATE_LIMIT_MULTIPLIER;
                else process.env.SOCKET_IP_RATE_LIMIT_MULTIPLIER = value;
                try {
                    let create: typeof createSocketRateLimiter = createSocketRateLimiter;
                    jest.isolateModules(() => {
                        create = require('../../middleware/rateLimit').createSocketRateLimiter;
                    });
                    return create;
                } finally {
                    if (orig === undefined) delete process.env.SOCKET_IP_RATE_LIMIT_MULTIPLIER;
                    else process.env.SOCKET_IP_RATE_LIMIT_MULTIPLIER = orig;
                }
            };

            it('caps one IP at 3x the per-socket limit by default', () => {
                expect(allowedFromOneIp(withMultiplier(undefined), 20)).toBe(6);
            });

            it('honours SOCKET_IP_RATE_LIMIT_MULTIPLIER (single-IP E2E harness)', () => {
                expect(allowedFromOneIp(withMultiplier('50'), 120)).toBe(100);
            });

            it('clamps a zero/negative/garbage multiplier instead of disabling the IP layer', () => {
                expect(allowedFromOneIp(withMultiplier('0'), 20)).toBe(2);
                expect(allowedFromOneIp(withMultiplier('-4'), 20)).toBe(2);
                expect(allowedFromOneIp(withMultiplier('abc'), 20)).toBe(6);
            });
        });

        describe('Global IP Rate Limiting', () => {
            it('should block when global IP rate limit is exceeded across different events', () => {
                // Create limiter with generous per-event limits but default 300/min global
                const highLimits = {
                    'event:a': { max: 200, window: 60000 },
                    'event:b': { max: 200, window: 60000 },
                };
                const rl = createSocketRateLimiter(highLimits);
                const next = jest.fn();

                const middlewareA = rl.getLimiter('event:a');
                const middlewareB = rl.getLimiter('event:b');

                // Send 160 requests via event:a + 160 via event:b = 320 total from same IP
                // Per-event limits (200 each) are not hit, but global (300) is
                for (let i = 0; i < 160; i++) {
                    middlewareA({ id: `global-s-${i}`, clientIP: '10.0.0.1' }, {}, next);
                }
                for (let i = 0; i < 160; i++) {
                    middlewareB({ id: `global-s2-${i}`, clientIP: '10.0.0.1' }, {}, next);
                }

                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Global IP rate limit exceeded'));
            });

            it('should not block different IPs independently', () => {
                const limits = {
                    'test:event': { max: 200, window: 60000 },
                };
                const rl = createSocketRateLimiter(limits);
                const middleware = rl.getLimiter('test:event');
                const next = jest.fn();

                // Two IPs each sending 150 requests (under 300 global limit per IP)
                for (let i = 0; i < 150; i++) {
                    middleware({ id: `s1-${i}`, clientIP: '10.1.1.1' }, {}, next);
                }
                for (let i = 0; i < 150; i++) {
                    middleware({ id: `s2-${i}`, clientIP: '10.2.2.2' }, {}, next);
                }

                const globalBlockCalls = mockLogger.warn.mock.calls.filter(
                    (c: any[]) => typeof c[0] === 'string' && c[0].includes('Global IP rate limit')
                );
                expect(globalBlockCalls.length).toBe(0);
            });

            it('should include global IP entries in getSize', () => {
                const limits = { 'test:event': { max: 100, window: 60000 } };
                const rl = createSocketRateLimiter(limits);
                const middleware = rl.getLimiter('test:event');
                const next = jest.fn();

                middleware({ id: 'size-socket', clientIP: '10.3.3.3' }, {}, next);

                // Size should include socket + IP + global IP entries
                expect(rl.getSize()).toBeGreaterThanOrEqual(3);
            });

            it('should track global blocks in blockedByIP metric', () => {
                const highLimits = {
                    'event:a': { max: 200, window: 60000 },
                    'event:b': { max: 200, window: 60000 },
                };
                const rl = createSocketRateLimiter(highLimits);
                const next = jest.fn();

                const middlewareA = rl.getLimiter('event:a');
                const middlewareB = rl.getLimiter('event:b');

                // Exceed global limit
                for (let i = 0; i < 200; i++) {
                    middlewareA({ id: `m-${i}`, clientIP: '10.5.5.5' }, {}, next);
                }
                for (let i = 0; i < 200; i++) {
                    middlewareB({ id: `m2-${i}`, clientIP: '10.5.5.5' }, {}, next);
                }

                const metrics = rl.getMetrics();
                expect(metrics.blockedByIP).toBeGreaterThan(0);
                expect(metrics.blockedRequests).toBeGreaterThan(0);
            });
        });

        describe('Session Rate Limiting', () => {
            it('should include session entries in getSize for authenticated sockets', () => {
                const limits = { 'test:event': { max: 100, window: 60000 } };
                const rl = createSocketRateLimiter(limits);
                const next = jest.fn();

                // Authenticated socket creates socket + session + IP + global-IP entries
                rl.getLimiter('test:event')({ id: 'auth', clientIP: '10.9.9.9', sessionId: 'sess-x' }, {}, next);

                expect(rl.getSize()).toBeGreaterThanOrEqual(4);
            });

            it('should reclaim stale session entries in cleanupStale (no unbounded leak)', () => {
                const realNow = Date.now();
                const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow);
                try {
                    const limits = { 'test:event': { max: 100, window: 1000 } };
                    const rl = createSocketRateLimiter(limits);
                    const middleware = rl.getLimiter('test:event');
                    const next = jest.fn();

                    // 20 distinct sessions (shared IP) each emit one event → one
                    // session entry per session.
                    for (let i = 0; i < 20; i++) {
                        middleware({ id: `sk-${i}`, clientIP: '10.8.8.8', sessionId: `sess-${i}` }, {}, next);
                    }
                    expect(rl.getSize()).toBeGreaterThanOrEqual(40);

                    // Advance past the event window so socket/session/IP entries are
                    // stale; only the 60s global-IP entry should survive the sweep.
                    nowSpy.mockReturnValue(realNow + 2000);
                    rl.cleanupStale();

                    // Before the fix, session entries were never swept and getSize
                    // stayed ~21. They must now be reclaimed.
                    expect(rl.getSize()).toBeLessThanOrEqual(1);
                } finally {
                    nowSpy.mockRestore();
                }
            });
        });
    });

    describe('filterTimestampsInPlace', () => {
        it('should be used by rate limiter for performance', () => {
            const limits = {
                'test:event': { max: 100, window: 1000 },
            };
            const rateLimiter = createSocketRateLimiter(limits);
            const middleware = rateLimiter.getLimiter('test:event');
            const mockSocket = { id: 'filter-socket', clientIP: '127.0.0.1' };
            const next = jest.fn();

            // Make many requests
            for (let i = 0; i < 50; i++) {
                middleware(mockSocket, {}, next);
            }

            // All should pass (under limit)
            expect(next).toHaveBeenCalledTimes(50);
            const errorCalls = next.mock.calls.filter((call) => call[0] instanceof Error);
            expect(errorCalls.length).toBe(0);
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
