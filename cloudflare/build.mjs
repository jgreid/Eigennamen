// Bundles the Worker with esbuild before wrangler deploys it (wrangler.toml
// [build]). The one thing wrangler's own bundler can't do: server code imports
// `../utils/logger` (winston, fs, CommonJS exports), which this swaps for
// src/shims/logger.ts. Node built-ins stay external; `nodejs_compat` provides them.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.join(here, 'src/shims/logger.ts');

const loggerShim = {
    name: 'logger-shim',
    setup(b) {
        b.onResolve({ filter: /(^|\/)utils\/logger(\.ts|\.js)?$/ }, () => ({ path: shim }));
    },
};

await build({
    entryPoints: [path.join(here, 'src/index.ts')],
    outfile: path.join(here, 'dist/index.js'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'import'],
    external: ['node:*', 'crypto', 'fs', 'path', 'async_hooks', 'util', 'events', 'buffer', 'stream', 'os', 'url'],
    plugins: [loggerShim],
    sourcemap: true,
    logLevel: 'warning',
});
