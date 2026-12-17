/**
 * The game-script twins (redisEmulator/twins/gameTwins.ts) against the real
 * revealCard.lua / submitClue.lua / endTurn.lua: the same seeded action stream
 * runs as `eval` on real Redis and as the twin on a mirrored emulator store, and
 * the reply and the game key (value and TTL) must match after every step. Also
 * the edges the op-level parity test can't see: a missing or corrupt key, the
 * default TTL for a key with no expiry, and the TIME fallback for a missing
 * timestamp.
 */
process.env['REDIS_URL'] = 'memory';

import type { RedisClientType } from 'redis';
import type { GameMode, GameState, Team } from '../../types';

import { connectRedis, disconnectRedis, getRedis } from '../../config/redis';
import * as gameService from '../../services/gameService';
import { REVEAL_CARD_SCRIPT, SUBMIT_CLUE_SCRIPT, END_TURN_SCRIPT } from '../../scripts';
import { hashString, seededRandom } from '../../services/game/boardGenerator';
import { revealCardTwin, submitClueTwin, endTurnTwin } from '../../redisEmulator/twins/gameTwins';
import { dumpEmu, dumpReal, keyspaceCanon, mirrorIntoStore, runBoth, ttlsClose } from '../helpers/twinParity';

const CONNECT_TIMEOUT_MS = 20000;
const ROOM = 'TWINGAME';
const GAME_KEY = `room:${ROOM}:game`;

function makeRng(seed: string): () => number {
    let s = hashString(seed);
    return () => seededRandom(s++);
}

async function freshGame(mode: GameMode, seed: string): Promise<void> {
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
}

describe('game-script twins match the Lua scripts on real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    for (const mode of ['classic', 'duet', 'match'] as GameMode[]) {
        it(`replies and writes identically through a seeded game (${mode})`, async () => {
            const redis = getRedis();
            for (let g = 0; g < 4; g++) {
                await freshGame(mode, `twin-${mode}-${g}`);
                const store = await mirrorIntoStore(redis, GAME_KEY);
                const rng = makeRng(`${mode}-${g}`);
                for (let step = 0; step < 60; step++) {
                    const game = JSON.parse(String(store.get(GAME_KEY))) as GameState;
                    if (game.gameOver && rng() < 0.3) break;
                    const other: Team = game.currentTurn === 'red' ? 'blue' : 'red';
                    const team = rng() < 0.1 ? other : rng() < 0.1 ? '' : game.currentTurn;
                    const ts = String(1_700_000_000_000 + step);
                    const r = rng();
                    let out: { real: unknown; emu: unknown };
                    if (r < 0.3) {
                        const number = String([-2, -1, 0, 1, 2, 3, 12][Math.floor(rng() * 7)]);
                        out = await runBoth(
                            redis,
                            store,
                            SUBMIT_CLUE_SCRIPT,
                            submitClueTwin,
                            [GAME_KEY],
                            [`CLUE${step}`, number, 'Sam', team, ts, '200', '600']
                        );
                    } else if (r < 0.88) {
                        const index = String(rng() < 0.05 ? 25 : Math.floor(rng() * 25));
                        out = await runBoth(
                            redis,
                            store,
                            REVEAL_CARD_SCRIPT,
                            revealCardTwin,
                            [GAME_KEY],
                            [index, ts, 'Ana', '200', team, '600']
                        );
                    } else {
                        out = await runBoth(
                            redis,
                            store,
                            END_TURN_SCRIPT,
                            endTurnTwin,
                            [GAME_KEY],
                            ['Bo', ts, '200', team, '600']
                        );
                    }
                    const where = `${mode} game ${g} step ${step}`;
                    expect({ where, reply: out.emu }).toEqual({ where, reply: out.real });
                    const real = await dumpReal(redis, GAME_KEY);
                    const emu = dumpEmu(store, GAME_KEY);
                    expect({ where, keys: keyspaceCanon(emu) }).toEqual({ where, keys: keyspaceCanon(real) });
                    expect(ttlsClose(real, emu)).toEqual([]);
                }
            }
        }, 60000);
    }

    it('answers NO_GAME and CORRUPTED_DATA like the scripts', async () => {
        const redis = getRedis();
        await redis.del(GAME_KEY);
        let store = await mirrorIntoStore(redis, GAME_KEY);
        for (const [script, twin, argv] of [
            [REVEAL_CARD_SCRIPT, revealCardTwin, ['3', '1', 'Ana', '200', '', '600']],
            [END_TURN_SCRIPT, endTurnTwin, ['Bo', '1', '200', '', '600']],
            [SUBMIT_CLUE_SCRIPT, submitClueTwin, ['TREE', '2', 'Sam', '', '1', '200', '600']],
        ] as const) {
            const out = await runBoth(redis, store, script, twin, [GAME_KEY], [...argv]);
            expect(out.emu).toEqual(out.real);
            expect(out.emu).toEqual({ error: 'NO_GAME' });
        }
        await redis.set(GAME_KEY, '{not json', { EX: 600 });
        store = await mirrorIntoStore(redis, GAME_KEY);
        const out = await runBoth(
            redis,
            store,
            END_TURN_SCRIPT,
            endTurnTwin,
            [GAME_KEY],
            ['Bo', '1', '200', '', '600']
        );
        expect(out.emu).toEqual(out.real);
    });

    it('falls back to the default TTL and to TIME like the scripts', async () => {
        const redis = getRedis();
        await freshGame('classic', 'twin-fallbacks');
        await (redis as unknown as RedisClientType).persist(GAME_KEY);
        const store = await mirrorIntoStore(redis, GAME_KEY);
        // No timestamp, bad history cap, bad default TTL: every fallback at once.
        const out = await runBoth(redis, store, END_TURN_SCRIPT, endTurnTwin, [GAME_KEY], ['Bo', '', 'x', '', '']);
        expect(out.emu).toEqual(out.real);
        const real = await dumpReal(redis, GAME_KEY);
        const emu = dumpEmu(store, GAME_KEY);
        expect(ttlsClose(real, emu)).toEqual([]);
        expect(emu[GAME_KEY]?.ttl).toBeGreaterThan(86000);
        const stamp = (JSON.parse(String(store.get(GAME_KEY))) as GameState).history?.at(-1)?.timestamp as number;
        expect(Math.abs(stamp - Date.now())).toBeLessThan(5000);
    });
});
