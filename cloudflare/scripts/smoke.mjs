// Post-deploy smoke check (deploy-cloudflare.yml): proves the deployed Worker
// serves the commit just deployed AND that the GameServer object behind it
// works for a browser on that address. `/health` alone is answered by the
// Worker, so a game server that fails to start, or that refuses the page's
// origin (v5.12.0: CORS_ORIGIN named workers.dev while players were on
// eigennamen.tearsinrain.ai), still looked healthy.
//
//   node scripts/smoke.mjs <url> <sha> [origin ...]
//
// Checks, each retried while a new deploy settles:
//   1. GET /health reports <sha>
//   2. GET /api/rooms/<code>/exists answers JSON from the game server
//   3. for each origin (default: <url>), a Socket.io handshake sent to <url> with
//      `Origin: <origin>` is accepted (CONNECT → "40")
//
// The deploy runs it against the Worker's workers.dev address with the players'
// origins: the custom domain's zone runs Bot Fight Mode, which answers GitHub's
// runners with 403, while the origin check is the game server's own and works the
// same on either address.
// Uses `ws` from ../server/node_modules (the workflow installs the server's deps).
import { createRequire } from 'node:module';

const trimSlashes = (url) => {
    let end = url.length;
    while (end > 0 && url[end - 1] === '/') end--;
    return url.slice(0, end);
};
const base = trimSlashes(process.argv[2] ?? '');
const sha = process.argv[3];
const origins = process.argv.slice(4).map(trimSlashes).filter(Boolean);
if (!base || !sha) {
    console.error('usage: node scripts/smoke.mjs <url> <sha> [origin ...]');
    process.exit(2);
}
if (origins.length === 0) origins.push(base);
const WebSocket = createRequire(new URL('../../server/package.json', import.meta.url))('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(name, fn, attempts = 10) {
    let last;
    for (let i = 1; i <= attempts; i++) {
        try {
            const detail = await fn();
            console.log(`ok   ${name}: ${detail}`);
            return;
        } catch (error) {
            last = error;
            console.log(`wait ${name} (${i}/${attempts}): ${error.message}`);
            await sleep(i * 3000);
        }
    }
    throw new Error(`${name}: ${last?.message}`);
}

async function health() {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
    const body = await res.text();
    if (!body.includes(`"sha":"${sha}"`)) throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
    return body;
}

async function gameServerRest() {
    const res = await fetch(`${base}/api/rooms/SMOKE0/exists`, { signal: AbortSignal.timeout(15_000) });
    const body = await res.text();
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch {
        throw new Error(`HTTP ${res.status}, not JSON: ${body.slice(0, 200)}`);
    }
    // 200 {exists}, or a 4xx from the server's own validation/rate limiter: either way it answered.
    if (res.status >= 500) throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
    return `HTTP ${res.status} ${JSON.stringify(parsed)}`;
}

function socketHandshake(origin) {
    return new Promise((resolve, reject) => {
        const url = `${base.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`;
        const ws = new WebSocket(url, { origin });
        const done = (fn, value) => {
            clearTimeout(timer);
            ws.removeAllListeners();
            ws.on('error', () => undefined);
            ws.terminate();
            fn(value);
        };
        const timer = setTimeout(() => done(reject, new Error('no CONNECT answer within 15s')), 15_000);
        ws.on('message', (data) => {
            const msg = String(data);
            if (msg.startsWith('0')) ws.send('40');
            else if (msg.startsWith('40')) done(resolve, `accepted with Origin ${origin}`);
            else if (msg.startsWith('44')) done(reject, new Error(`refused: ${msg.slice(2)}`));
        });
        ws.on('unexpected-response', (_req, res) => done(reject, new Error(`HTTP ${res.statusCode} on upgrade`)));
        ws.on('error', (error) => done(reject, error));
    });
}

try {
    await retry('health reports the deployed commit', health);
    await retry('game server answers REST', gameServerRest, 5);
    for (const origin of origins) {
        await retry(`game server accepts a socket from ${origin}`, () => socketHandshake(origin), 5);
    }
} catch (error) {
    console.error(`::error::${base}: ${error.message}`);
    process.exit(1);
}
