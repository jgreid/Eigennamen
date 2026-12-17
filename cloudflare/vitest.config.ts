import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain ESM helper shared with build.mjs, no type declarations
import { inlineLuaVite } from './inlineLua.mjs';

// Same logger swap and Lua inlining as build.mjs, so tests run the code the Worker ships.
const shim = fileURLToPath(new URL('./src/shims/logger.ts', import.meta.url));

export default defineConfig({
    plugins: [inlineLuaVite],
    resolve: {
        alias: [{ find: /^(\.\.?\/)+(.*\/)?utils\/logger$/, replacement: shim }],
    },
    test: {
        include: ['test/**/*.test.ts'],
        environment: 'node',
    },
});
