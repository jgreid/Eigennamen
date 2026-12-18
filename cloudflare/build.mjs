// Bundles the Worker with esbuild before wrangler deploys it (wrangler.toml
// [build]) with the transforms in bundleHelpers.mjs: the winston logger swapped
// for src/shims/logger.ts, the Lua files inlined into scripts/index.ts, and the
// socket handlers' test-only `module.exports` lines dropped. Node built-ins stay external;
// `nodejs_compat` provides them.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { serverSourcesEsbuild } from './bundleHelpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
await build({
    entryPoints: [path.join(here, 'src/index.ts')],
    outfile: path.join(here, 'dist/index.js'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker'],
    // Node built-ins come from the runtime (nodejs_compat); bare names too, as server deps use them.
    external: ['cloudflare:*', 'node:*', ...builtinModules],
    plugins: [serverSourcesEsbuild],
    // Dependencies that reach for their own directory (swagger-ui-dist, Socket.io's
    // client-file route) get the bundle root; server modules get their real
    // directory from defineDirname in bundleHelpers.mjs (a bound name wins).
    define: { __dirname: '"/bundle"', __filename: '"/bundle/index.js"' },
    // CommonJS dependencies (socket.io, engine.io, ws, debug…) call require('http')
    // and the like, which an ES module bundle can only do through a runtime
    // `require`. nodejs_compat's createRequire provides one for Node built-ins.
    banner: { js: "import { createRequire as __cjsRequire } from 'node:module'; const require = __cjsRequire('/');" },
    sourcemap: true,
    logLevel: 'warning',
});
