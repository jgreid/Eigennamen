/**
 * Lua ↔ TypeScript parity for the pure game ops (services/game/gameOps.ts).
 *
 * The Cloudflare room Durable Object (R92) runs revealCardOp / submitClueOp /
 * endTurnOp instead of revealCard.lua / submitClue.lua / endTurn.lua. This suite
 * boots a real embedded Redis, creates a game through gameService.createGame,
 * copies it, and then drives the SAME seeded action sequence through the real
 * scripts (on Redis) and through the ops (on the copy). After every action it
 * compares the result (or error code) and the WHOLE game, timestamps and
 * nicknames included. The sequences mix legal moves with every rejection the
 * scripts make: no clue, a second clue, wrong team, paused, revealed card, bad
 * index, guesses exhausted, game over.
 */
process.env['REDIS_URL'] = 'memory';

import type { GameMode, GameState, Team } from '../../types';

import { connectRedis, disconnectRedis, getRedis } from '../../config/redis';
import * as gameService from '../../services/gameService';
import { REVEAL_CARD_SCRIPT, SUBMIT_CLUE_SCRIPT, END_TURN_SCRIPT } from '../../scripts';
import { hashString, seededRandom } from '../../services/game/boardGenerator';
import { revealCardOp, submitClueOp, endTurnOp, type GameOpResult } from '../../services/game/gameOps';
import { GAME_HISTORY } from '../../config/constants';

const CONNECT_TIMEOUT_MS = 20000;
const ROOM = 'OPSPARITY';
const GAME_KEY = `room:${ROOM}:game`;
const SEEDS_PER_MODE = 12;
const STEPS_PER_GAME = 70;

/**
 * Canonical form for comparison. cjson encodes an empty Lua table as `{}`, and
 * a nullable result field may be absent or null (the R-contract in CLAUDE.md),
 * so: drop null/undefined object fields and treat `[]` and `{}` alike.
 */
function canon(value: unknown): unknown {
    if (Array.isArray(value)) return value.length === 0 ? '<empty>' : value.map(canon);
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== null && v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canon(v)] as const);
        return entries.length === 0 ? '<empty>' : Object.fromEntries(entries);
    }
    return value;
}

type Action =
    | { kind: 'clue'; word: string; number: number; team: Team | ''; player: string }
    | { kind: 'reveal'; index: number; team: Team | ''; player: string }
    | { kind: 'endTurn'; team: Team | ''; player: string }
    | { kind: 'pause'; paused: boolean };

function makeRng(seed: string): () => number {
    let s = hashString(seed);
    return () => seededRandom(s++);
}

function nextAction(rng: () => number, game: GameState): Action {
    const r = rng();
    const other: Team = game.currentTurn === 'red' ? 'blue' : 'red';
    // Mostly the right team; sometimes the wrong one, sometimes no guard at all.
    const team: Team | '' = rng() < 0.08 ? other : rng() < 0.1 ? '' : game.currentTurn;
    const player = rng() < 0.5 ? 'Ana' : 'Bo';
    if (r < 0.04) return { kind: 'pause', paused: !game.paused };
    if (r < 0.3) {
        // -2 and 12 exercise the clamp; most are -1..3.
        const pick = Math.floor(rng() * 8);
        const number = [-2, -1, 0, 1, 2, 3, 2, 12][pick] as number;
        return { kind: 'clue', word: `CLUE${Math.floor(rng() * 1000)}`, number, team, player };
    }
    if (r < 0.88) {
        const unrevealed = game.revealed.map((rev, i) => (rev ? -1 : i)).filter((i) => i >= 0);
        let index: number;
        const q = rng();
        if (q < 0.04) index = 25;
        else if (q < 0.06) index = -1;
        else if (q < 0.16 && unrevealed.length < 25) {
            const revealed = game.revealed.map((rev, i) => (rev ? i : -1)).filter((i) => i >= 0);
            index = revealed[Math.floor(rng() * revealed.length)] as number;
        } else if (unrevealed.length === 0) index = Math.floor(rng() * 25);
        else index = unrevealed[Math.floor(rng() * unrevealed.length)] as number;
        return { kind: 'reveal', index, team, player };
    }
    return { kind: 'endTurn', team, player };
}

async function runLua(action: Exclude<Action, { kind: 'pause' }>, timestamp: number): Promise<unknown> {
    const redis = getRedis();
    const max = String(GAME_HISTORY.MAX_ENTRIES);
    let raw: unknown;
    if (action.kind === 'clue') {
        raw = await redis.eval(SUBMIT_CLUE_SCRIPT, {
            keys: [GAME_KEY],
            arguments: [action.word, String(action.number), action.player, action.team, String(timestamp), max, '600'],
        });
    } else if (action.kind === 'reveal') {
        raw = await redis.eval(REVEAL_CARD_SCRIPT, {
            keys: [GAME_KEY],
            arguments: [String(action.index), String(timestamp), action.player, max, action.team, '600'],
        });
    } else {
        raw = await redis.eval(END_TURN_SCRIPT, {
            keys: [GAME_KEY],
            arguments: [action.player, String(timestamp), max, action.team, '600'],
        });
    }
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    if (parsed['error']) return { error: parsed['error'] };
    const { success: _success, ...rest } = parsed;
    return rest;
}

function runTs(game: GameState, action: Exclude<Action, { kind: 'pause' }>, timestamp: number): unknown {
    const ctx = {
        player: action.player,
        timestamp,
        expectedTeam: action.team,
        maxHistoryEntries: GAME_HISTORY.MAX_ENTRIES,
    };
    let out: GameOpResult<unknown>;
    if (action.kind === 'clue') out = submitClueOp(game, action.word, action.number, ctx);
    else if (action.kind === 'reveal') out = revealCardOp(game, action.index, ctx);
    else out = endTurnOp(game, ctx);
    return out.ok ? out.result : { error: out.error };
}

async function readLuaGame(): Promise<GameState> {
    return JSON.parse(String(await getRedis().get(GAME_KEY))) as GameState;
}

async function runGame(mode: GameMode, seed: string): Promise<{ steps: number; errors: Set<string> }> {
    const redis = getRedis();
    await redis.set(
        `room:${ROOM}`,
        JSON.stringify({
            code: ROOM,
            hostSessionId: 'h',
            status: 'waiting',
            settings: { gameMode: mode },
            createdAt: 0,
        }),
        { EX: 600 }
    );
    await redis.del(GAME_KEY);
    await gameService.createGame(ROOM, { gameMode: mode, seed });
    const ts = await readLuaGame();
    const rng = makeRng(`${mode}:${seed}`);
    const errors = new Set<string>();

    let steps = 0;
    for (; steps < STEPS_PER_GAME; steps++) {
        const action = nextAction(rng, ts);
        if (action.kind === 'pause') {
            ts.paused = action.paused;
            const lua = await readLuaGame();
            lua.paused = action.paused;
            await redis.set(GAME_KEY, JSON.stringify(lua), { EX: 600 });
            continue;
        }
        const timestamp = 1_700_000_000_000 + steps;
        const luaResult = await runLua(action, timestamp);
        const tsResult = runTs(ts, action, timestamp);
        const where = `${mode} seed=${seed} step=${steps} ${JSON.stringify(action)}`;

        expect({ where, result: canon(tsResult) }).toEqual({ where, result: canon(luaResult) });
        expect({ where, game: canon(ts) }).toEqual({ where, game: canon(await readLuaGame()) });

        const err = (tsResult as { error?: string }).error;
        if (err) errors.add(err);
        if (ts.gameOver && rng() < 0.5) break;
    }
    return { steps, errors };
}

describe('gameOps parity with the Lua game scripts (real Redis)', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    const seenErrors = new Set<string>();

    for (const mode of ['classic', 'duet', 'match'] as GameMode[]) {
        it(`matches the scripts move for move in ${mode} mode`, async () => {
            for (let i = 0; i < SEEDS_PER_MODE; i++) {
                const { errors } = await runGame(mode, `parity-${mode}-${i}`);
                errors.forEach((e) => seenErrors.add(e));
            }
        }, 60000);
    }

    it('exercised every rejection the scripts make', () => {
        for (const code of [
            'INVALID_INDEX',
            'GAME_OVER',
            'GAME_PAUSED',
            'NOT_YOUR_TURN',
            'NO_CLUE_GIVEN',
            'ALREADY_REVEALED',
            'CLUE_ALREADY_GIVEN',
        ]) {
            expect(seenErrors).toContain(code);
        }
    });
});
