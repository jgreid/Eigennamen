import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Same logger swap as build.mjs, so tests run the code the Worker ships.
const shim = fileURLToPath(new URL('./src/shims/logger.ts', import.meta.url));

export default defineConfig({
    resolve: {
        alias: [{ find: /^(\.\.?\/)+(.*\/)?utils\/logger$/, replacement: shim }],
    },
    test: {
        include: ['test/**/*.test.ts'],
        environment: 'node',
    },
});
