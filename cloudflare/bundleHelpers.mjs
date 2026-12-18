// Build helpers shared by build.mjs (esbuild, the Worker bundle) and
// vitest.config.ts (tests), so tests run the code the Worker ships.
//
// 1. Logger: server code imports utils/logger (winston, fs, CommonJS exports);
//    every import that resolves to that file gets src/shims/logger.ts instead.
// 2. Lua: a Worker has no filesystem, but server/src/scripts/index.ts loads each Lua
// script with fs.readFileSync at import time. The Redis emulator dispatches
// `eval` by the exact script text, so the Worker build (build.mjs) and tests
// (vitest.config.ts) rewrite that module: every `loadLua('x.lua')` becomes the
// file's contents as a string literal, and the fs/path imports and the loader go.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const LOGGER_SHIM = path.join(here, 'src/shims/logger.ts');
const LOGGER_FILE = /[\\/]server[\\/]src[\\/]utils[\\/]logger(\.ts)?$/;

/** True when `specifier`, imported from `importerDir`, is the server's winston logger. */
function isServerLogger(specifier, importerDir) {
    if (!/(^|\/)logger(\.ts|\.js)?$/.test(specifier) || !specifier.startsWith('.')) return false;
    return LOGGER_FILE.test(path.resolve(importerDir, specifier).replace(/\.js$/, ''));
}

export const SCRIPTS_INDEX = /[\\/]server[\\/]src[\\/]scripts[\\/]index\.ts$/;

export function inlineLuaSource(source, scriptsDir) {
    let out = source
        .replace(/^import fs from 'fs';\n/m, '')
        .replace(/^import path from 'path';\n/m, '')
        .replace(/^function loadLua\(filename: string\): string \{\n[\s\S]*?^\}\n/m, '');
    out = out.replace(/loadLua\('([\w.]+\.lua)'\)/g, (_, file) =>
        JSON.stringify(fs.readFileSync(path.join(scriptsDir, file), 'utf8'))
    );
    if (/readFileSync|loadLua\(/.test(out)) {
        throw new Error('inlineLua: scripts/index.ts changed shape; update cloudflare/bundleHelpers.mjs');
    }
    return out;
}

/** Vite/vitest plugin: the same three transforms as serverSourcesEsbuild. */
export const serverSourcesVite = {
    name: 'server-sources',
    enforce: 'pre',
    resolveId(source, importer) {
        return importer && isServerLogger(source, path.dirname(importer)) ? LOGGER_SHIM : null;
    },
    transform(code, id) {
        if (!SERVER_SRC_ID.test(id)) return null;
        let out = code;
        if (SCRIPTS_INDEX.test(id)) out = inlineLuaSource(out, path.dirname(id));
        if (out.includes('module.exports')) out = stripCjsInterop(out);
        return out === code ? null : out;
    },
};

// Socket handler modules end with `module.exports = handlers;` (a CommonJS
// interop for tests that require() them) next to their real ESM `export default`.
// In the Worker's ES module bundle `module` does not exist, so those lines would
// throw at load; drop them. Only whole-line assignments are removed.
const CJS_INTEROP = /^module\.exports(?:\.\w+)? = [\w.]+;\n/gm;
const SERVER_SRC = /[\\/]server[\\/]src[\\/].*\.ts$/;
const SERVER_SRC_ID = /[\\/]server[\\/]src[\\/].*\.ts(\?.*)?$/;

export function stripCjsInterop(source) {
    return source.replace(CJS_INTEROP, '');
}

// A few server modules build paths from `__dirname` (public/ for the Express
// app and the admin page), which an ES module does not have. The Worker gives
// each such module the directory it would have under /bundle, the runtime's
// read-only module tree: the paths stay well-formed and the reads behind them
// fail softly (the Worker serves public/ as static assets instead).
const REPO_ROOT = path.resolve(here, '..');
export function defineDirname(source, file) {
    if (!/\b__dirname\b/.test(source)) return source;
    const dir = path.posix.join('/bundle', path.relative(REPO_ROOT, path.dirname(file)).split(path.sep).join('/'));
    return `const __dirname = ${JSON.stringify(dir)};\n${source}`;
}

/** esbuild plugin: logger shim, Lua inlining and CommonJS-interop stripping for server sources. */
export const serverSourcesEsbuild = {
    name: 'server-sources',
    setup(b) {
        b.onResolve({ filter: /logger(\.ts|\.js)?$/ }, (args) =>
            isServerLogger(args.path, args.resolveDir) ? { path: LOGGER_SHIM } : undefined
        );
        b.onLoad({ filter: SERVER_SRC }, async (args) => {
            let contents = await fs.promises.readFile(args.path, 'utf8');
            if (SCRIPTS_INDEX.test(args.path)) contents = inlineLuaSource(contents, path.dirname(args.path));
            if (contents.includes('module.exports')) contents = stripCjsInterop(contents);
            contents = defineDirname(contents, args.path);
            return { contents, loader: 'ts' };
        });
    },
};
