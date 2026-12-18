import type { Request, Response, NextFunction, Router as ExpressRouter } from 'express';
import type { AdminRequest } from '../types/admin';

import express from 'express';
import path from 'path';
import rateLimit from 'express-rate-limit';
import logger from '../utils/logger';
import { API_RATE_LIMITS } from '../config/constants';
import { audit } from '../services/auditService';
import { verifyAdminPassword } from '../utils/adminPassword';

import statsRouter from './admin/statsRoutes';
import roomRouter from './admin/roomRoutes';
import auditRouter from './admin/auditRoutes';

const router: ExpressRouter = express.Router();

/**
 * Basic Authentication Middleware
 * Requires ADMIN_PASSWORD environment variable to be set
 * Uses the shared scrypt verifier (utils/adminPassword) to avoid blocking the
 * event loop during password hashing — the SAME path the metrics guard uses (N35).
 */
async function basicAuth(req: AdminRequest, res: Response, next: NextFunction): Promise<Response | void> {
    const adminPassword = process.env.ADMIN_PASSWORD;

    // If no admin password is configured, deny all access. Still advertise the
    // Basic scheme so every admin 401 carries a WWW-Authenticate challenge
    // consistently (the two other 401 branches below already do).
    if (!adminPassword) {
        logger.warn('Admin access attempted but ADMIN_PASSWORD not configured');
        res.setHeader('WWW-Authenticate', 'Basic realm="Admin Dashboard"');
        return res.status(401).json({
            error: {
                code: 'ADMIN_NOT_CONFIGURED',
                message: 'Admin access is not configured on this server',
            },
        });
    }

    // Check for Authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Basic ')) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Admin Dashboard"');
        return res.status(401).json({
            error: {
                code: 'AUTH_REQUIRED',
                message: 'Authentication required',
            },
        });
    }

    // Decode and verify credentials. The hash comparison runs UNCONDITIONALLY on
    // whatever was supplied (empty string if none) — access is granted only when
    // the constant-time check passes, never gated on a user-controlled value. This
    // keeps the work (and timing) uniform and avoids a user-controlled bypass.
    try {
        const base64Credentials = authHeader.split(' ')[1] ?? '';
        const credentials = Buffer.from(base64Credentials, 'base64').toString('utf-8');
        // Split on first colon only — RFC 7617 allows colons in passwords
        const colonIndex = credentials.indexOf(':');
        const username = colonIndex >= 0 ? credentials.substring(0, colonIndex) : credentials;
        const password = colonIndex >= 0 ? credentials.substring(colonIndex + 1) : '';

        // Shared async scrypt verifier (constant-time; never blocks the loop).
        if (await verifyAdminPassword(password)) {
            req.adminUsername = username || 'admin';
            // Audit successful login
            Promise.resolve(audit.adminLogin(req.ip ?? '', true)).catch((err: Error) =>
                logger.warn('Audit log failed', { error: err.message })
            );
            return next();
        }
    } catch (error) {
        logger.warn('Failed to decode admin credentials', {
            error: error instanceof Error ? error.message : String(error),
        });
    }

    // Audit failed login
    Promise.resolve(audit.adminLogin(req.ip ?? '', false)).catch((err: Error) =>
        logger.warn('Audit log failed', { error: err.message })
    );

    res.setHeader('WWW-Authenticate', 'Basic realm="Admin Dashboard"');
    return res.status(401).json({
        error: {
            code: 'AUTH_INVALID',
            message: 'Invalid credentials',
        },
    });
}

// Rate limiter for admin routes to prevent brute force and abuse
const adminLimiter = rateLimit({
    windowMs: API_RATE_LIMITS.ADMIN.window,
    max: API_RATE_LIMITS.ADMIN.max,
    standardHeaders: true,
    legacyHeaders: false,
    // Skip rate limiting in test environment
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
        logger.warn('Admin rate limit exceeded', { ip: _req.ip });
        res.status(429).json({
            error: {
                code: 'RATE_LIMITED',
                message: 'Too many requests, please try again later',
            },
        });
    },
});

// Apply rate limiting first, then basic auth to all admin routes
router.use(adminLimiter);
router.use(basicAuth);

/**
 * GET /admin - Serve the admin dashboard HTML page
 */
function adminPageError(res: Response, err: unknown): void {
    logger.error('Failed to serve admin.html', { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({
        error: {
            code: 'ADMIN_PAGE_ERROR',
            message: 'Failed to load admin dashboard',
        },
    });
}

/**
 * Where the dashboard document comes from when there is no filesystem: the
 * Cloudflare Durable Object reads it from the Worker's static assets. Unset
 * (Node), it is sent from public/ on disk.
 */
let adminPageLoader: (() => Promise<string>) | null = null;
export function setAdminPageLoader(loader: (() => Promise<string>) | null): void {
    adminPageLoader = loader;
}

router.get('/', (_req: Request, res: Response) => {
    if (adminPageLoader) {
        adminPageLoader().then(
            (html) => {
                res.set('Cache-Control', 'no-cache');
                res.type('html').send(html);
            },
            (err: unknown) => adminPageError(res, err)
        );
        return;
    }
    const adminHtmlPath = path.join(__dirname, '../../public/admin.html');
    res.sendFile(adminHtmlPath, (err?: Error | null) => {
        if (err) adminPageError(res, err);
    });
});

// Mount sub-routers
router.use(statsRouter);
router.use(roomRouter);
router.use(auditRouter);

export { basicAuth };
export default router;

// CommonJS compat
module.exports = router;
module.exports.default = router;
module.exports.basicAuth = basicAuth;
module.exports.setAdminPageLoader = setAdminPageLoader;
