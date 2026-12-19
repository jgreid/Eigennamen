/**
 * wrangler.toml consistency: every custom domain an environment serves players
 * on must also be an origin its game server accepts (PUBLIC_ORIGINS), or every
 * socket from that domain is refused as cross-origin, which is what happened to
 * the first production deploy on eigennamen.tearsinrain.ai.
 *
 * A tiny section reader rather than a TOML parser: the file's layout (top-level
 * keys, then `[section]` headers) is all these checks need.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { allowedOrigins } from '../src/gameServer';

const toml = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../wrangler.toml'), 'utf8');

/** The body of `[name]` (top level when name is ''), up to the next header. */
function section(name: string): string {
    const lines = toml.split('\n');
    const start = name === '' ? 0 : lines.findIndex((l) => l.trim() === `[${name}]`) + 1;
    if (name !== '' && start === 0) return '';
    const out: string[] = [];
    for (const line of lines.slice(start)) {
        if (/^\s*\[/.test(line)) break;
        out.push(line);
    }
    return out.join('\n');
}

function customDomains(body: string): string[] {
    const routes = /^routes\s*=\s*\[(.*)\]\s*$/m.exec(body)?.[1] ?? '';
    return [...routes.matchAll(/pattern\s*=\s*"([^"]+)"\s*,\s*custom_domain\s*=\s*true/g)].map((m) => m[1] as string);
}

function publicOrigins(body: string): string[] {
    const value = /^PUBLIC_ORIGINS\s*=\s*"([^"]*)"/m.exec(body)?.[1] ?? '';
    return value
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
}

describe('wrangler.toml', () => {
    it('production accepts sockets from each of its custom domains', () => {
        const domains = customDomains(section(''));
        expect(domains.length).toBeGreaterThan(0);
        const origins = publicOrigins(section('vars'));
        for (const domain of domains) expect(origins).toContain(`https://${domain}`);
    });

    it('production keeps its workers.dev address, which the deploy smoke-checks', () => {
        // wrangler turns workers.dev off once a route exists; the zone's Bot Fight
        // Mode answers GitHub's runners 403 on the custom domain.
        expect(section('')).toMatch(/^workers_dev\s*=\s*true\s*$/m);
    });

    it('staging declares no custom domain it would not accept', () => {
        const domains = customDomains(section('env.staging'));
        const origins = publicOrigins(section('env.staging.vars'));
        for (const domain of domains) expect(origins).toContain(`https://${domain}`);
    });
});

describe('allowedOrigins', () => {
    it("adds the public origins to the deploy's CORS_ORIGIN, once each", () => {
        expect(
            allowedOrigins(
                'https://eigennamen.trystero.workers.dev/',
                'https://eigennamen.tearsinrain.ai, https://eigennamen.trystero.workers.dev'
            )
        ).toBe('https://eigennamen.trystero.workers.dev,https://eigennamen.tearsinrain.ai');
    });

    it('leaves local dev (no CORS_ORIGIN) and a wildcard alone', () => {
        expect(allowedOrigins(undefined, 'https://eigennamen.tearsinrain.ai')).toBeUndefined();
        expect(allowedOrigins('', 'https://eigennamen.tearsinrain.ai')).toBe('');
        expect(allowedOrigins('*', 'https://eigennamen.tearsinrain.ai')).toBe('*');
    });

    it('keeps CORS_ORIGIN as it is when there are no public origins', () => {
        expect(allowedOrigins('https://a.example', undefined)).toBe('https://a.example');
    });
});
