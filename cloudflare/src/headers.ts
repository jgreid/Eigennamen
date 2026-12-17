/**
 * Security headers for every Worker response, mirroring the production helmet
 * config in server/src/app.ts: strict CSP with no 'unsafe-inline', same-origin
 * connections only (N36), no framing, HSTS over HTTPS.
 *
 * The CSP's report-uri is left out until the Worker has a /api/csp-report route.
 */

const CSP_DIRECTIVES = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "media-src 'self'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
];

/** The CSP; over HTTPS it also upgrades stray http:// subresources (helmet does this in production only). */
export function contentSecurityPolicy(secure: boolean): string {
    return (secure ? [...CSP_DIRECTIVES, 'upgrade-insecure-requests'] : CSP_DIRECTIVES).join('; ');
}

export function securityHeaders(secure: boolean): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Security-Policy': contentSecurityPolicy(secure),
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
        'Cross-Origin-Resource-Policy': 'same-origin',
        // app.ts sets the same: none of these browser features is used by the game.
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'X-Frame-Options': 'DENY',
        'X-Permitted-Cross-Domain-Policies': 'none',
    };
    if (secure) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains; preload';
    return headers;
}

/**
 * Cache-Control as app.ts sets it: the service worker is never cached, and HTML
 * always revalidates so cache-busted asset URLs take effect right after a deploy.
 * Null leaves the asset's own caching alone.
 */
export function cacheControlFor(pathname: string, contentType: string | null): string | null {
    if (pathname === '/service-worker.js') return 'no-cache, no-store, must-revalidate';
    if (contentType?.startsWith('text/html')) return 'no-cache';
    return null;
}
