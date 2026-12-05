#!/usr/bin/env node
// SessionStart hook: fresh cloud sessions start without node_modules. Install
// them once so tests, lint and the format hook work from the first command.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const server = path.join(root, 'server');
if (!existsSync(path.join(server, 'package.json'))) process.exit(0);
if (existsSync(path.join(server, 'node_modules', '.package-lock.json'))) process.exit(0);

try {
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: server, stdio: ['ignore', 'ignore', 'pipe'] });
    console.log('Installed server dependencies (npm ci).');
} catch (err) {
    console.log(`npm ci failed; run it manually in server/. ${String(err.stderr || err.message).slice(0, 500)}`);
}
