/**
 * Remote bot decisions (R96): the request/answer contract, the local decision
 * the container makes, and every way a remote answer falls back to local.
 */
import type { GameState, Player } from '../../types';
import {
    adviceFromWire,
    adviceToWire,
    decideLocally,
    decideRemotely,
    hasRemoteBotDecider,
    isRemoteDeciderWaking,
    setRemoteBotDecider,
    suggestRemotely,
    wakeRemoteDecider,
    type ActionRequest,
} from '../../bots/remoteDecision';
import { playOneAction } from '../../bots/playOneAction';
import { resolveClicker, resolveSpymaster } from '../../bots/strategies/registry';
import { resolveSkill } from '../../bots/presets';
import { makeRng } from '../../bots/rng';

jest.mock('../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const WORDS = ['APPLE', 'RIVER', 'TIGER', 'MOUNTAIN', 'OCEAN', 'BANK', 'LION', 'PIANO', 'MOON'];

function game(overrides: Partial<GameState> = {}): GameState {
    return {
        id: 'g',
        seed: 'abc',
        wordListId: null,
        words: WORDS,
        types: ['red', 'red', 'blue', 'neutral', 'red', 'blue', 'neutral', 'assassin', 'blue'],
        revealed: WORDS.map(() => false),
        currentTurn: 'red',
        redScore: 0,
        blueScore: 0,
        redTotal: 3,
        blueTotal: 3,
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
        ...overrides,
    };
}

function seat(role: 'spymaster' | 'clicker'): Player {
    return {
        sessionId: 'bot-1',
        roomCode: 'R',
        nickname: 'B',
        team: 'red',
        role,
        isHost: false,
        connected: true,
        isBot: true,
        lastSeen: 0,
    };
}

function request(role: 'spymaster' | 'clicker', g: GameState): ActionRequest {
    return {
        kind: 'action',
        game: g,
        seat: seat(role),
        strategyId: role === 'spymaster' ? 'embeddingSpymaster' : 'greedyClicker',
        skillPreset: 'expert',
        seed: 42,
        gameMode: 'classic',
    };
}

afterEach(() => {
    setRemoteBotDecider(null);
    delete process.env.BOT_REMOTE_TIMEOUT_MS;
});

describe('decideLocally (what the container runs)', () => {
    it('matches the controller-side decision for a spymaster and a clicker', async () => {
        for (const role of ['spymaster', 'clicker'] as const) {
            const g =
                role === 'clicker'
                    ? game({
                          currentClue: { team: 'red', word: 'FRUIT', number: 1, spymaster: 'Red Spy', timestamp: 1 },
                          guessesAllowed: 2,
                      })
                    : game();
            const req = request(role, g);
            const skill = resolveSkill(req.skillPreset, req.seed);
            const strategy =
                role === 'spymaster' ? resolveSpymaster(req.strategyId, skill) : resolveClicker(req.strategyId, skill);
            const local = playOneAction(g, req.seat, strategy, {
                gameMode: 'classic',
                skill,
                rng: makeRng(req.seed),
            });
            // The request survives JSON, as it does on the wire.
            expect(await decideLocally(JSON.parse(JSON.stringify(req)))).toEqual(local);
        }
    });

    it('answers advisor suggestions', async () => {
        const out = await decideLocally({
            kind: 'suggest',
            view: {
                role: 'clicker',
                team: 'red',
                gameMode: 'classic',
                words: WORDS,
                revealed: WORDS.map(() => false),
                types: [],
                currentTurn: 'red',
                currentClue: { word: 'ANIMAL', number: 2, team: 'red' },
                guessesUsed: 0,
                guessesAllowed: 0,
            },
            seed: 3,
            max: 3,
        });
        expect(Array.isArray(out)).toBe(true);
    });
});

describe('LLM advice on the wire', () => {
    it('round-trips its Maps through JSON', () => {
        const advice = {
            clueProposals: [{ word: 'JUNGLE', targets: ['TIGER'] }],
            proposalReads: new Map([['JUNGLE', new Map([['TIGER', 0.9]])]]),
            guessScores: new Map([['TIGER', 0.7]]),
        };
        const back = adviceFromWire(JSON.parse(JSON.stringify(adviceToWire(advice as never))));
        expect(back?.proposalReads?.get('JUNGLE')?.get('TIGER')).toBe(0.9);
        expect(back?.guessScores?.get('TIGER')).toBe(0.7);
        expect(back?.clueProposals).toEqual(advice.clueProposals);
        expect(adviceToWire(undefined)).toBeUndefined();
    });
});

describe('decideRemotely / suggestRemotely fallbacks', () => {
    const req = request('spymaster', game());

    it('is null with no decider installed', async () => {
        expect(hasRemoteBotDecider()).toBe(false);
        expect(await decideRemotely(req)).toBeNull();
    });

    it("returns the decider's valid action", async () => {
        setRemoteBotDecider(async () => ({ kind: 'clue', word: 'ORCHARD', number: 2 }));
        expect(await decideRemotely(req)).toEqual({ kind: 'clue', word: 'ORCHARD', number: 2 });
    });

    it.each([
        ['an unknown kind', { kind: 'pass' }],
        ['a clue with no word', { kind: 'clue', word: '', number: 1 }],
        ['a negative reveal', { kind: 'reveal', index: -1 }],
        ['not an object', 'clue'],
    ])('is null for %s', async (_label, answer) => {
        setRemoteBotDecider(async () => answer);
        expect(await decideRemotely(req)).toBeNull();
    });

    it('is null when the decider throws', async () => {
        setRemoteBotDecider(async () => {
            throw new Error('down');
        });
        expect(await decideRemotely(req)).toBeNull();
    });

    it('is null when the decider is slower than BOT_REMOTE_TIMEOUT_MS', async () => {
        process.env.BOT_REMOTE_TIMEOUT_MS = '20';
        setRemoteBotDecider(() => new Promise((resolve) => setTimeout(() => resolve({ kind: 'endTurn' }), 200)));
        expect(await decideRemotely(req)).toBeNull();
    });

    it('validates suggestion lists', async () => {
        const sreq = { kind: 'suggest' as const, view: {} as never, seed: 1, max: 3 };
        setRemoteBotDecider(async () => [{ index: 1, confidence: 0.5, reason: 'r' }]);
        expect(await suggestRemotely(sreq)).toEqual([{ index: 1, confidence: 0.5, reason: 'r' }]);
        setRemoteBotDecider(async () => [{ index: 'x' }]);
        expect(await suggestRemotely(sreq)).toBeNull();
    });
});

describe('waking state (the "smart bots are waking" notice)', () => {
    const req = request('spymaster', game());

    it('is never waking without a decider, and waking a missing decider is a no-op', async () => {
        expect(isRemoteDeciderWaking()).toBe(false);
        expect(await wakeRemoteDecider()).toBeNull();
        setRemoteBotDecider(async () => ({ kind: 'endTurn' }));
        expect(await wakeRemoteDecider()).toBeNull(); // no waker installed
    });

    it('turns on when the decider fails and off when a valid answer lands', async () => {
        let up = false;
        setRemoteBotDecider(async () => {
            if (!up) throw new Error('decider answered HTTP 503');
            return { kind: 'endTurn' };
        });
        expect(isRemoteDeciderWaking()).toBe(false);
        await decideRemotely(req);
        expect(isRemoteDeciderWaking()).toBe(true);
        up = true;
        expect(await decideRemotely(req)).toEqual({ kind: 'endTurn' });
        expect(isRemoteDeciderWaking()).toBe(false);
    });

    it('turns on when the decider times out', async () => {
        process.env.BOT_REMOTE_TIMEOUT_MS = '20';
        setRemoteBotDecider(() => new Promise(() => undefined));
        await decideRemotely(req);
        expect(isRemoteDeciderWaking()).toBe(true);
    });

    it('follows the waker, and treats a failing waker as still waking', async () => {
        let ready = false;
        setRemoteBotDecider(
            async () => ({ kind: 'endTurn' }),
            async () => ready
        );
        expect(await wakeRemoteDecider()).toBe(false);
        expect(isRemoteDeciderWaking()).toBe(true);
        ready = true;
        expect(await wakeRemoteDecider()).toBe(true);
        expect(isRemoteDeciderWaking()).toBe(false);

        setRemoteBotDecider(
            async () => ({ kind: 'endTurn' }),
            async () => {
                throw new Error('boom');
            }
        );
        expect(await wakeRemoteDecider()).toBe(false);
        expect(isRemoteDeciderWaking()).toBe(true);
    });
});
