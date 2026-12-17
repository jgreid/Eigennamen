import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain ESM helper shared with build.mjs, no type declarations
import { serverSourcesVite } from './bundleHelpers.mjs';

export default defineConfig({
    plugins: [serverSourcesVite],
    resolve: {
        alias: [
            {
                find: 'cloudflare:workers',
                replacement: fileURLToPath(new URL('./test/stubs/cloudflareWorkers.ts', import.meta.url)),
            },
        ],
    },
    test: {
        include: ['test/**/*.test.ts'],
        environment: 'node',
    },
});
