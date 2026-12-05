#!/usr/bin/env node
// PostToolUse hook: after Claude edits a file under server/, format it with
// Prettier and lint it with ESLint. Lint failures are fed back to Claude
// (exit code 2) so they get fixed in the same turn instead of in CI.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

let input;
try {
    input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
    process.exit(0);
}
const file = input?.tool_input?.file_path;
if (!file) process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const server = path.join(root, 'server');
const abs = path.resolve(root, file);
const rel = path.relative(server, abs);
if (rel.startsWith('..') || path.isAbsolute(rel)) process.exit(0);
if (!/\.(ts|js|mjs)$/.test(rel) || rel.startsWith('public' + path.sep) || rel.startsWith('dist' + path.sep)) {
    process.exit(0);
}
if (!existsSync(path.join(server, 'node_modules', '.bin'))) process.exit(0);

const run = (bin, args) =>
    execFileSync(path.join(server, 'node_modules', '.bin', bin), args, {
        cwd: server,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
    });

try {
    run('prettier', ['--write', '--log-level', 'warn', rel]);
} catch {
    // A file Prettier cannot parse will also fail ESLint below, which reports it.
}

// ESLint only covers src/ and the top-level config files (see the lint script).
if (!rel.startsWith('src' + path.sep) && rel.includes(path.sep)) process.exit(0);
try {
    run('eslint', ['--max-warnings', '0', rel]);
} catch (err) {
    process.stderr.write(`ESLint found problems in ${rel}:\n${err.stdout || ''}${err.stderr || ''}`);
    process.exit(2);
}
