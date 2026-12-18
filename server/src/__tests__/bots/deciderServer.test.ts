/**
 * The bot decision service the Cloudflare container runs (R96).
 */
import type { AddressInfo } from 'net';
import type http from 'http';

import { createDeciderServer, type DeciderServerState } from '../../bots/deciderServer';

jest.mock('../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const WORDS = ['APPLE', 'RIVER', 'TIGER', 'MOUNTAIN'];
const game = {
    id: 'g',
    seed: 'abc',
    wordListId: null,
    words: WORDS,
    types: ['red', 'red', 'blue', 'neutral'],
    revealed: [false, false, false, false],
    currentTurn: 'red',
    redScore: 0,
    blueScore: 0,
    redTotal: 2,
    blueTotal: 1,
    gameOver: false,
    winner: null,
    currentClue: null,
    guessesUsed: 0,
    guessesAllowed: 0,
    clues: [],
    history: [],
    stateVersion: 1,
    createdAt: 0,
    gameMode: 'classic',
};
const seat = { sessionId: 'b', roomCode: 'R', nickname: 'B', team: 'red', role: 'spymaster', isBot: true };

let server: http.Server;
let base: string;
const state: DeciderServerState = { ready: false };

beforeAll(async () => {
    server = createDeciderServer(state);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('decider service', () => {
    it('reports 503 until warm, then 200', async () => {
        state.ready = false;
        expect((await fetch(`${base}/health`)).status).toBe(503);
        state.ready = true;
        const res = await fetch(`${base}/health`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ready: true, backend: expect.any(String) });
    });

    it('answers a spymaster decision with a clue', async () => {
        const res = await fetch(`${base}/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                kind: 'action',
                game,
                seat,
                strategyId: 'embeddingSpymaster',
                skillPreset: 'intermediate',
                seed: 5,
                gameMode: 'classic',
            }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ kind: 'clue', word: expect.any(String) });
    });

    it.each([
        ['not JSON', 'nope'],
        ['an unknown kind', JSON.stringify({ kind: 'other' })],
        ['an action without a game', JSON.stringify({ kind: 'action', seat, seed: 1 })],
    ])('rejects %s with 400', async (_label, body) => {
        const res = await fetch(`${base}/decide`, { method: 'POST', body });
        expect(res.status).toBe(400);
    });

    it('404s other paths', async () => {
        expect((await fetch(`${base}/nope`)).status).toBe(404);
    });
});
