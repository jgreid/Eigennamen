/**
 * Socket Authentication Middleware Tests
 *
 * Comprehensive tests for session validation, IP tracking, rate limiting,
 * and JWT verification.
 */

const {
    authenticateSocket,
    requireAuth,
    getClientIP,
    validateSession,
    validateOrigin,
} = require('../../middleware/socketAuth');

// Mock dependencies
jest.mock('../../utils/logger', () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

jest.mock('../../services/playerService', () => ({
    getPlayer: jest.fn(),
    setSocketMapping: jest.fn(),
    validateSocketAuthToken: jest.fn(),
}));

jest.mock('../../config/jwt', () => ({
    verifyToken: jest.fn(),
    verifyTokenWithClaims: jest.fn(),
    isJwtEnabled: jest.fn(),
    JWT_ERROR_CODES: {
        TOKEN_EXPIRED: 'TOKEN_EXPIRED',
        TOKEN_INVALID: 'TOKEN_INVALID',
        TOKEN_MALFORMED: 'TOKEN_MALFORMED',
        CLAIMS_MISMATCH: 'CLAIMS_MISMATCH',
        JWT_NOT_CONFIGURED: 'JWT_NOT_CONFIGURED',
    },
}));

jest.mock('../../config/redis', () => ({
    getRedis: jest.fn(),
}));

jest.mock('../../config/constants', () => ({
    SESSION_SECURITY: {
        MAX_SESSION_AGE_MS: 24 * 60 * 60 * 1000, // 24 hours
        MAX_VALIDATION_ATTEMPTS_PER_IP: 20,
        IP_MISMATCH_ALLOWED: true,
        SESSION_ID_MIN_LENGTH: 36,
        RECONNECTION_TOKEN_TTL_SECONDS: 300,
        RECONNECTION_TOKEN_LENGTH: 32,
    },
    REDIS_TTL: {
        SESSION_VALIDATION_WINDOW: 60,
    },
    ERROR_CODES: {
        SESSION_EXPIRED: 'SESSION_EXPIRED',
        SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
        SESSION_VALIDATION_RATE_LIMITED: 'SESSION_VALIDATION_RATE_LIMITED',
    },
}));

const logger = require('../../utils/logger');
const playerService = require('../../services/playerService');
const { verifyToken, verifyTokenWithClaims, isJwtEnabled, JWT_ERROR_CODES } = require('../../config/jwt');
const { getRedis } = require('../../config/redis');

describe('Socket Authentication Middleware', () => {
    let mockRedis;

    beforeEach(() => {
        jest.clearAllMocks();

        mockRedis = {
            incr: jest.fn(),
            expire: jest.fn(),
            eval: jest.fn(),
            set: jest.fn(),
            get: jest.fn(),
            del: jest.fn(),
        };
        getRedis.mockReturnValue(mockRedis);
    });

    describe('shouldTrustProxy / getClientIP', () => {
        const createMockSocket = (
            address,
            forwardedFor: string | null = null,
            flyClientIP: string | null = null
        ): any => ({
            handshake: {
                address,
                headers: {
                    'x-forwarded-for': forwardedFor,
                    ...(flyClientIP !== null ? { 'fly-client-ip': flyClientIP } : {}),
                },
            },
        });

        afterEach(() => {
            // Clean up environment variables
            delete process.env.TRUST_PROXY;
            delete process.env.FLY_APP_NAME;
            delete process.env.FLY_ALLOC_ID;
            delete process.env.DYNO;
        });

        test('returns direct socket address when no proxy trust configured', () => {
            const socket = createMockSocket('192.168.1.100', '10.0.0.1');
            const ip = getClientIP(socket);
            expect(ip).toBe('192.168.1.100');
        });

        test('returns X-Forwarded-For when TRUST_PROXY=true', () => {
            process.env.TRUST_PROXY = 'true';
            const socket = createMockSocket('192.168.1.100', '10.0.0.1');
            const ip = getClientIP(socket);
            expect(ip).toBe('10.0.0.1');
        });

        test('returns X-Forwarded-For when TRUST_PROXY=1', () => {
            process.env.TRUST_PROXY = '1';
            const socket = createMockSocket('192.168.1.100', '203.0.113.50');
            const ip = getClientIP(socket);
            expect(ip).toBe('203.0.113.50');
        });

        test('returns X-Forwarded-For when FLY_APP_NAME is set', () => {
            process.env.FLY_APP_NAME = 'my-app';
            const socket = createMockSocket('172.16.0.1', '198.51.100.25');
            const ip = getClientIP(socket);
            expect(ip).toBe('198.51.100.25');
        });

        test('returns X-Forwarded-For when DYNO is set (Heroku)', () => {
            process.env.DYNO = 'web.1';
            const socket = createMockSocket('10.0.0.1', '192.0.2.100');
            const ip = getClientIP(socket);
            expect(ip).toBe('192.0.2.100');
        });

        test('extracts rightmost IP from multiple X-Forwarded-For entries (anti-spoofing)', () => {
            process.env.TRUST_PROXY = 'true';
            const socket = createMockSocket('172.16.0.1', '203.0.113.50, 198.51.100.25, 192.0.2.100');
            const ip = getClientIP(socket);
            expect(ip).toBe('192.0.2.100');
        });

        test('returns socket address when X-Forwarded-For is empty', () => {
            process.env.TRUST_PROXY = 'true';
            const socket = createMockSocket('192.168.1.100', '');
            const ip = getClientIP(socket);
            expect(ip).toBe('192.168.1.100');
        });

        test('returns socket address when X-Forwarded-For is null', () => {
            process.env.TRUST_PROXY = 'true';
            const socket = createMockSocket('192.168.1.100', null);
            const ip = getClientIP(socket);
            expect(ip).toBe('192.168.1.100');
        });

        test('ignores a spoofable Fly-Client-IP under generic TRUST_PROXY (not on Fly)', () => {
            // A non-Fly reverse proxy does not strip Fly-Client-IP, so a client
            // could forge it. Under bare TRUST_PROXY the header must NOT be trusted;
            // X-Forwarded-For (rightmost, proxy-appended) is used instead.
            process.env.TRUST_PROXY = 'true';
            const socket = createMockSocket('172.16.0.1', '198.51.100.25', '6.6.6.6');
            const ip = getClientIP(socket);
            expect(ip).toBe('198.51.100.25');
        });

        test('trusts Fly-Client-IP only when actually deployed on Fly.io', () => {
            process.env.FLY_APP_NAME = 'my-app';
            const socket = createMockSocket('172.16.0.1', '198.51.100.25', '203.0.113.7');
            const ip = getClientIP(socket);
            expect(ip).toBe('203.0.113.7');
        });
    });

    describe('validateSessionAge', () => {
        // N29: removed a vacuous `expect(true).toBe(true)` placeholder here —
        // `validateSessionAge` isn't exported, so it asserted nothing. Session-age
        // behaviour is covered by the `validateSession` integration cases below.
        test('session age validation via validateSession - valid session', async () => {
            const validPlayer = {
                sessionId: 'valid-session',
                createdAt: Date.now() - 1 * 60 * 60 * 1000, // 1 hour ago
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(validPlayer);

            const result = await validateSession('valid-session', '192.168.1.1');

            expect(result.valid).toBe(true);
            expect(result.player).toBe(validPlayer);
        });

        test('session age validation via validateSession - expired session', async () => {
            const expiredPlayer = {
                sessionId: 'expired-session',
                createdAt: Date.now() - 25 * 60 * 60 * 1000, // 25 hours ago
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(expiredPlayer);

            const result = await validateSession('expired-session', '192.168.1.1');

            expect(result.valid).toBe(false);
            expect(result.reason).toBe('SESSION_EXPIRED');
        });

        test('session with connectedAt instead of createdAt - valid', async () => {
            const player = {
                sessionId: 'test-session',
                connectedAt: Date.now() - 1 * 60 * 60 * 1000, // 1 hour ago
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(player);

            const result = await validateSession('test-session', '192.168.1.1');

            expect(result.valid).toBe(true);
        });
    });

    describe('validateIPConsistency', () => {
        test('IP consistency via validateSession - no previous IP recorded', async () => {
            const player = {
                sessionId: 'test-session',
                createdAt: Date.now(),
                lastIP: null,
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(player);

            const result = await validateSession('test-session', '192.168.1.1');

            expect(result.valid).toBe(true);
            expect(result.ipMismatch).toBe(false);
        });

        test('IP consistency via validateSession - IP matches', async () => {
            const player = {
                sessionId: 'test-session',
                createdAt: Date.now(),
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(player);

            const result = await validateSession('test-session', '192.168.1.1');

            expect(result.valid).toBe(true);
            expect(result.ipMismatch).toBe(false);
        });

        test('IP consistency via validateSession - IP mismatch (allowed)', async () => {
            const player = {
                sessionId: 'test-session',
                nickname: 'TestPlayer',
                roomCode: 'ABC123',
                createdAt: Date.now(),
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(player);

            const result = await validateSession('test-session', '10.0.0.1');

            expect(result.valid).toBe(true);
            expect(result.ipMismatch).toBe(true);
            expect(logger.warn).toHaveBeenCalledWith(
                'IP mismatch on session reconnection',
                expect.objectContaining({
                    sessionId: 'test-session',
                    previousIP: '192.168.1.1',
                    currentIP: '10.0.0.1',
                })
            );
        });
    });

    describe('validateSession', () => {
        test('returns rate limited when exceeded', async () => {
            mockRedis.eval.mockResolvedValue(100);

            const result = await validateSession('test-session', '192.168.1.1');

            expect(result.valid).toBe(false);
            expect(result.reason).toBe('SESSION_VALIDATION_RATE_LIMITED');
        });

        test('returns session not found when player does not exist', async () => {
            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(null);

            const result = await validateSession('nonexistent-session', '192.168.1.1');

            expect(result.valid).toBe(false);
            expect(result.reason).toBe('SESSION_NOT_FOUND');
        });

        test('returns valid session with player data', async () => {
            const player = {
                sessionId: 'valid-session',
                createdAt: Date.now(),
                lastIP: '192.168.1.1',
            };

            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            playerService.getPlayer.mockResolvedValue(player);

            const result = await validateSession('valid-session', '192.168.1.1');

            expect(result.valid).toBe(true);
            expect(result.player).toEqual(player);
            expect(result.ipMismatch).toBe(false);
        });
    });

    describe('authenticateSocket', () => {
        const createMockSocket = (auth = {}, address = '192.168.1.1'): any => ({
            id: 'socket-123',
            handshake: {
                auth,
                address,
                headers: {},
            },
        });

        test('generates new session ID when none provided', async () => {
            const socket = createMockSocket({});
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(socket.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
            expect(next).toHaveBeenCalledWith();
        });

        test('rejects invalid session ID format', async () => {
            const socket = createMockSocket({ sessionId: 'invalid-format' });
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(logger.warn).toHaveBeenCalledWith('Invalid session ID format rejected', expect.any(Object));
            expect(socket.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
            expect(next).toHaveBeenCalledWith();
        });

        test('allows session reuse when no existing player', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid });
            const next = jest.fn();

            playerService.getPlayer.mockResolvedValue(null);
            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(socket.sessionId).toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });

        test('allows session continuity from same IP when player is connected', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid });
            const next = jest.fn();

            playerService.getPlayer.mockResolvedValue({
                sessionId: validUuid,
                connected: true,
                lastIP: '192.168.1.1', // Same IP as the socket
            });
            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            // Same IP = legitimate reconnection (page refresh / network blip)
            expect(socket.sessionId).toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });

        test('blocks session hijacking from different IP when player is connected', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid }, '10.0.0.99');
            const next = jest.fn();

            playerService.getPlayer.mockResolvedValue({
                sessionId: validUuid,
                connected: true,
                lastIP: '192.168.1.1', // Different IP from the socket
            });
            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(logger.warn).toHaveBeenCalledWith(
                'Session hijacking attempt blocked: different IP',
                expect.any(Object)
            );
            expect(socket.sessionId).not.toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });

        test('validates disconnected player session without requiring token', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({
                sessionId: validUuid,
            });
            const next = jest.fn();

            const disconnectedPlayer = {
                sessionId: validUuid,
                connected: false,
                createdAt: Date.now(),
                lastIP: '192.168.1.1',
            };

            playerService.getPlayer.mockResolvedValue(disconnectedPlayer);
            playerService.setSocketMapping.mockResolvedValue(true);
            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            // Auth middleware validates session (age + IP) but does NOT require
            // a reconnection token — token validation is for the explicit
            // room:reconnect flow, not the socket auth middleware.
            expect(socket.sessionId).toBe(validUuid);
            expect(playerService.validateSocketAuthToken).not.toHaveBeenCalled();
            expect(next).toHaveBeenCalledWith();
        });

        test('generates new session when session validation fails for disconnected player', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid });
            const next = jest.fn();

            const disconnectedPlayer = {
                sessionId: validUuid,
                connected: false,
                // Session created 25 hours ago — exceeds MAX_SESSION_AGE_MS (24h)
                createdAt: Date.now() - 25 * 60 * 60 * 1000,
                lastIP: '192.168.1.1',
            };

            playerService.getPlayer.mockResolvedValue(disconnectedPlayer);
            playerService.setSocketMapping.mockResolvedValue(true);
            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            // Expired session → new UUID generated
            expect(socket.sessionId).not.toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });

        test('flags IP mismatch on socket when detected', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            // Token must be 64 hex characters (32 bytes * 2)
            const validHexToken = 'c'.repeat(64);
            const socket = createMockSocket(
                {
                    sessionId: validUuid,
                    reconnectToken: validHexToken,
                },
                '10.0.0.1'
            );
            const next = jest.fn();

            const disconnectedPlayer = {
                sessionId: validUuid,
                connected: false,
                createdAt: Date.now(),
                lastIP: '192.168.1.1', // Different IP
            };

            playerService.getPlayer.mockResolvedValue(disconnectedPlayer);
            playerService.validateSocketAuthToken.mockResolvedValue(true);
            playerService.setSocketMapping.mockResolvedValue(true);
            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(socket.ipMismatch).toBe(true);
            expect(socket.sessionId).toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });

        test('verifies JWT token when provided and enabled', async () => {
            const socket = createMockSocket({ token: 'valid-jwt-token' });
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(true);
            verifyTokenWithClaims.mockReturnValue({
                valid: true,
                decoded: { userId: 'user-123', email: 'test@test.com' },
            });

            await authenticateSocket(socket, next);

            expect(verifyTokenWithClaims).toHaveBeenCalledWith('valid-jwt-token', expect.any(Object));
            expect(socket.userId).toBe('user-123');
            expect(socket.user).toEqual({ userId: 'user-123', email: 'test@test.com' });
            expect(socket.jwtVerified).toBe(true);
            expect(logger.debug).toHaveBeenCalledWith('JWT token verified for socket', expect.any(Object));
        });

        test('handles invalid JWT token gracefully', async () => {
            const socket = createMockSocket({ token: 'invalid-jwt-token' });
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(true);
            verifyTokenWithClaims.mockReturnValue({
                valid: false,
                error: JWT_ERROR_CODES.TOKEN_INVALID,
                message: 'Invalid token',
            });

            await authenticateSocket(socket, next);

            expect(socket.userId).toBeUndefined();
            expect(logger.debug).toHaveBeenCalledWith('JWT token validation failed for socket', expect.any(Object));
            expect(next).toHaveBeenCalledWith();
        });

        test('skips JWT verification when not enabled', async () => {
            const socket = createMockSocket({ token: 'some-token' });
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(verifyToken).not.toHaveBeenCalled();
            expect(socket.userId).toBeUndefined();
        });

        test('stores client IP on socket', async () => {
            const socket = createMockSocket({}, '203.0.113.50');
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(socket.clientIP).toBe('203.0.113.50');
        });

        test('calls setSocketMapping with IP', async () => {
            const socket = createMockSocket({}, '192.168.1.100');
            const next = jest.fn();

            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(playerService.setSocketMapping).toHaveBeenCalledWith(
                socket.sessionId,
                'socket-123',
                '192.168.1.100'
            );
        });

        test('handles authentication errors gracefully', async () => {
            const socket = createMockSocket({});
            const next = jest.fn();

            playerService.setSocketMapping.mockRejectedValue(new Error('Redis error'));
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(logger.error).toHaveBeenCalledWith('Socket authentication error:', expect.any(Error));
            expect(next).toHaveBeenCalledWith(expect.any(Error));
        });

        test('generates new session when validation fails', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid });
            const next = jest.fn();

            const disconnectedPlayer = {
                sessionId: validUuid,
                connected: false,
                createdAt: Date.now() - 25 * 60 * 60 * 1000, // Expired
                lastIP: '192.168.1.1',
            };

            playerService.getPlayer.mockResolvedValue(disconnectedPlayer);
            playerService.setSocketMapping.mockResolvedValue(true);
            mockRedis.eval.mockResolvedValue(1);
            mockRedis.expire.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            expect(socket.sessionId).not.toBe(validUuid);
            expect(logger.warn).toHaveBeenCalledWith('Session validation failed', expect.any(Object));
        });

        test('allows session continuity when connected player has no lastIP recorded', async () => {
            const validUuid = '550e8400-e29b-41d4-a716-446655440000';
            const socket = createMockSocket({ sessionId: validUuid });
            const next = jest.fn();

            playerService.getPlayer.mockResolvedValue({
                sessionId: validUuid,
                connected: true,
                // no lastIP field — first connection had no IP tracking
            });
            playerService.setSocketMapping.mockResolvedValue(true);
            isJwtEnabled.mockReturnValue(false);

            await authenticateSocket(socket, next);

            // No lastIP = can't distinguish hijacking from legitimate reconnect → allow
            expect(socket.sessionId).toBe(validUuid);
            expect(next).toHaveBeenCalledWith();
        });
    });

    describe('requireAuth', () => {
        test('allows request when userId is present', () => {
            const socket = { userId: 'user-123' };
            const next = jest.fn();

            requireAuth(socket, next);

            expect(next).toHaveBeenCalledWith();
        });

        test('rejects request when userId is missing', () => {
            const socket = {};
            const next = jest.fn();

            requireAuth(socket, next);

            expect(next).toHaveBeenCalledWith(expect.any(Error));
            expect(next.mock.calls[0][0].message).toBe('Authentication required');
        });

        test('rejects request when userId is null', () => {
            const socket = { userId: null };
            const next = jest.fn();

            requireAuth(socket, next);

            expect(next).toHaveBeenCalledWith(expect.any(Error));
        });

        test('rejects request when userId is undefined', () => {
            const socket = { userId: undefined };
            const next = jest.fn();

            requireAuth(socket, next);

            expect(next).toHaveBeenCalledWith(expect.any(Error));
        });
    });

    describe('validateOrigin', () => {
        const originalEnv = { ...process.env };

        afterEach(() => {
            process.env = { ...originalEnv };
        });

        test('allows all origins in dev with wildcard CORS', () => {
            process.env.NODE_ENV = 'development';
            process.env.CORS_ORIGIN = '*';
            const socket = { id: 's1', handshake: { headers: { origin: 'http://evil.com' }, address: '127.0.0.1' } };
            expect(validateOrigin(socket).valid).toBe(true);
        });

        test('allows missing origin in dev', () => {
            process.env.NODE_ENV = 'development';
            process.env.CORS_ORIGIN = 'http://example.com';
            const socket = { id: 's1', handshake: { headers: {}, address: '127.0.0.1' } };
            expect(validateOrigin(socket).valid).toBe(true);
        });

        test('rejects missing origin in production with explicit CORS', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'http://example.com';
            const socket = { id: 's1', handshake: { headers: {}, address: '127.0.0.1', auth: {} } };
            const result = validateOrigin(socket);
            expect(result.valid).toBe(false);
            expect(result.reason).toBe('Origin header required in production');
            expect(logger.warn).toHaveBeenCalledWith(
                'WebSocket connection rejected: missing origin header in production',
                expect.any(Object)
            );
        });

        test('allows exact match origin', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'http://example.com';
            const socket = { id: 's1', handshake: { headers: { origin: 'http://example.com' }, address: '127.0.0.1' } };
            expect(validateOrigin(socket).valid).toBe(true);
        });

        test('allows wildcard subdomain match', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = '*.example.com';
            const socket = {
                id: 's1',
                handshake: { headers: { origin: 'http://sub.example.com' }, address: '127.0.0.1' },
            };
            expect(validateOrigin(socket).valid).toBe(true);
        });

        test('rejects disallowed origin', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'http://example.com';
            const socket = {
                id: 's1',
                handshake: {
                    headers: { origin: 'http://evil.com' },
                    address: '127.0.0.1',
                    auth: { sessionId: 'test-session' },
                },
            };
            const result = validateOrigin(socket);
            expect(result.valid).toBe(false);
            expect(result.reason).toContain('not allowed');
        });

        // N34: the WS check now compares the FULL origin (scheme+host+port) via the
        // shared isOriginAllowed predicate, matching the HTTP CSRF layer — the old
        // hostname-only match let a mismatched scheme or port through.
        test('rejects a mismatched scheme (http when only https is allowed)', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'https://app.example.com';
            const socket = {
                id: 's1',
                handshake: {
                    headers: { origin: 'http://app.example.com' },
                    address: '127.0.0.1',
                    auth: { sessionId: 'test-session' },
                },
            };
            const result = validateOrigin(socket);
            expect(result.valid).toBe(false);
            expect(result.reason).toContain('not allowed');
        });

        test('rejects a mismatched port', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'https://app.example.com';
            const socket = {
                id: 's1',
                handshake: {
                    headers: { origin: 'https://app.example.com:8443' },
                    address: '127.0.0.1',
                    auth: { sessionId: 'test-session' },
                },
            };
            const result = validateOrigin(socket);
            expect(result.valid).toBe(false);
            expect(result.reason).toContain('not allowed');
        });

        test('rejects a malformed origin URL', () => {
            process.env.NODE_ENV = 'production';
            process.env.CORS_ORIGIN = 'https://app.example.com';
            const socket = {
                id: 's1',
                handshake: { headers: { origin: 'not-a-url' }, address: '127.0.0.1' },
            };
            const result = validateOrigin(socket);
            expect(result.valid).toBe(false);
            expect(result.reason).toBe('Malformed origin URL');
        });
    });

    describe('checkValidationRateLimit - in-memory fallback', () => {
        const { checkValidationRateLimit } = require('../../middleware/auth/sessionValidator');

        test('falls back to in-memory rate limiting when Redis fails', async () => {
            mockRedis.eval.mockRejectedValue(new Error('Redis unavailable'));

            const result = await checkValidationRateLimit('192.168.1.1');

            expect(result.allowed).toBe(true);
            expect(result.attempts).toBe(1);
            expect(logger.error).toHaveBeenCalledWith(
                'Rate limit Redis check failed, using in-memory fallback:',
                'Redis unavailable'
            );
        });

        test('in-memory fallback increments across calls for the same IP', async () => {
            mockRedis.eval.mockRejectedValue(new Error('Redis down'));

            const r1 = await checkValidationRateLimit('10.0.0.50');
            const r2 = await checkValidationRateLimit('10.0.0.50');
            const r3 = await checkValidationRateLimit('10.0.0.50');

            expect(r1.attempts).toBe(1);
            expect(r2.attempts).toBe(2);
            expect(r3.attempts).toBe(3);
            expect(r1.allowed).toBe(true);
            expect(r3.allowed).toBe(true);
        });

        test('in-memory fallback rate limits after exceeding max attempts', async () => {
            mockRedis.eval.mockRejectedValue(new Error('Redis down'));

            // MAX_VALIDATION_ATTEMPTS_PER_IP is mocked as 20
            for (let i = 0; i < 20; i++) {
                await checkValidationRateLimit('10.0.0.99');
            }

            const result = await checkValidationRateLimit('10.0.0.99');
            expect(result.allowed).toBe(false);
            expect(result.attempts).toBe(21);
        });
    });

    describe('validateRoomReconnectToken', () => {
        const { validateRoomReconnectToken } = require('../../middleware/auth/sessionValidator');

        test('rejects token with invalid format (wrong length)', async () => {
            const result = await validateRoomReconnectToken('session-1', 'tooshort', '192.168.1.1');

            expect(result).toBe(false);
            expect(logger.warn).toHaveBeenCalledWith(
                'Invalid reconnection token format',
                expect.objectContaining({
                    sessionId: 'session-1',
                })
            );
            // Should not even call playerService when format is invalid
            expect(playerService.validateSocketAuthToken).not.toHaveBeenCalled();
        });

        test('rejects token with invalid format (non-hex characters)', async () => {
            // 64 chars but contains 'g' which is not valid hex
            const badToken = 'g'.repeat(64);
            const result = await validateRoomReconnectToken('session-1', badToken, '192.168.1.1');

            expect(result).toBe(false);
            expect(playerService.validateSocketAuthToken).not.toHaveBeenCalled();
        });

        test('accepts valid token when playerService confirms it', async () => {
            const validToken = 'a'.repeat(64);
            playerService.validateSocketAuthToken.mockResolvedValue(true);

            const result = await validateRoomReconnectToken('session-1', validToken, '192.168.1.1');

            expect(result).toBe(true);
            expect(playerService.validateSocketAuthToken).toHaveBeenCalledWith('session-1', validToken);
        });

        test('rejects valid-format token when playerService rejects it', async () => {
            const validToken = 'b'.repeat(64);
            playerService.validateSocketAuthToken.mockResolvedValue(false);

            const result = await validateRoomReconnectToken('session-1', validToken, '192.168.1.1');

            expect(result).toBe(false);
            expect(logger.warn).toHaveBeenCalledWith(
                'Reconnection token validation failed',
                expect.objectContaining({
                    sessionId: 'session-1',
                    hasToken: true,
                })
            );
        });

        test('delegates to playerService when no token provided', async () => {
            playerService.validateSocketAuthToken.mockResolvedValue(true);

            const result = await validateRoomReconnectToken('session-1', undefined, '192.168.1.1');

            expect(result).toBe(true);
            expect(playerService.validateSocketAuthToken).toHaveBeenCalledWith('session-1', undefined);
        });
    });

    describe('authenticateSocket - edge cases', () => {
        test('handles socket with no auth object gracefully', async () => {
            isJwtEnabled.mockReturnValue(false);
            const socket = {
                id: 'sock-1',
                handshake: {
                    headers: {},
                    address: '1.2.3.4',
                    auth: {},
                },
            };
            const next = jest.fn();
            await authenticateSocket(socket, next);
            // Should succeed with a new session ID assigned
            expect(next).toHaveBeenCalledWith();
            expect(socket).toHaveProperty('sessionId');
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
