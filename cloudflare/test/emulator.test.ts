/**
 * The Redis emulator as the Worker sees it: scripts/index.ts with its Lua files
 * inlined (inlineLua.mjs), the twins dispatching by that text, and a game move
 * running through the emulated client.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import * as scripts from '../../server/src/scripts/index';
import { EmulatedRedisClient } from '../../server/src/redisEmulator/client';
// @ts-expect-error plain ESM helper, no type declarations
import { inlineLuaSource } from '../inlineLua.mjs';

const scriptsDir = new URL('../../server/src/scripts/', import.meta.url);

describe('Lua inlining for the Worker', () => {
    it('turns every loadLua call into the file contents and drops fs', () => {
        const source = readFileSync(new URL('index.ts', scriptsDir), 'utf8');
        const out = inlineLuaSource(source, scriptsDir.pathname) as string;
        expect(out).not.toMatch(/readFileSync|from 'fs'|from 'path'|loadLua/);
        const luaFiles = readdirSync(scriptsDir).filter((f) => f.endsWith('.lua'));
        expect(Object.keys(scripts)).toHaveLength(luaFiles.length);
    });

    it('the imported module carries the real script texts', () => {
        expect(scripts.RELEASE_LOCK_SCRIPT).toBe(readFileSync(new URL('releaseLock.lua', scriptsDir), 'utf8'));
    });

    it('runs a game script on the emulated client', async () => {
        const redis = new EmulatedRedisClient();
        await redis.set('lock:x', 'me', { EX: 5 });
        expect(await redis.eval(scripts.RELEASE_LOCK_SCRIPT, { keys: ['lock:x'], arguments: ['me'] })).toBe(1);
        expect(await redis.get('lock:x')).toBeNull();
    });
});
