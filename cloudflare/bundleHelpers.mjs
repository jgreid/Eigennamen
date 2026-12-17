// A Worker has no filesystem, but server/src/scripts/index.ts loads each Lua
// script with fs.readFileSync at import time. The Redis emulator dispatches
// `eval` by the exact script text, so the Worker build (build.mjs) and tests
// (vitest.config.ts) rewrite that module: every `loadLua('x.lua')` becomes the
// file's contents as a string literal, and the fs/path imports and the loader go.
import fs from 'node:fs';
import path from 'node:path';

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
        throw new Error('inlineLua: scripts/index.ts changed shape; update cloudflare/inlineLua.mjs');
    }
    return out;
}

/** esbuild plugin. */
export const inlineLuaEsbuild = {
    name: 'inline-lua',
    setup(b) {
        b.onLoad({ filter: SCRIPTS_INDEX }, async (args) => ({
            contents: inlineLuaSource(await fs.promises.readFile(args.path, 'utf8'), path.dirname(args.path)),
            loader: 'ts',
        }));
    },
};

/** Vite/vitest plugin. */
export const inlineLuaVite = {
    name: 'inline-lua',
    enforce: 'pre',
    transform(code, id) {
        return SCRIPTS_INDEX.test(id) ? inlineLuaSource(code, path.dirname(id)) : null;
    },
};
