/**
 * Extended Game Service Tests
 *
 * Tests for decomposed reveal functions and game operations
 * to improve coverage from 42% to 65%+
 *
 * Also includes comprehensive tests for async functions:
 * - createGame with custom word lists and database word lists
 * - getGame with corrupted data handling
 * - revealCard and revealCardOptimized with all outcomes
 * - endTurn complete flow
 * - forfeitGame complete flow
 * - cleanupGame
 * - Lock acquisition and retry logic
 * - Lua script error handling
 */

const { BOARD_SIZE, ERROR_CODES, DEFAULT_WORDS } = require('../../config/constants');

// Mock Redis before requiring gameService
const mockMultiResult = [['OK']];
const mockMulti = {
    set: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(mockMultiResult),
};

const mockRedis = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    expire: jest.fn(),
    watch: jest.fn(),
    unwatch: jest.fn(),
    multi: jest.fn(() => mockMulti),
    eval: jest.fn(),
    ttl: jest.fn().mockResolvedValue(86400),
};

// executeGameTransaction commits through compareAndSetGame.lua (R18). Emulate
// that script on top of the MULTI mocks these suites already drive: the write
// lands in mockMulti.set with the key's TTL (or the fallback), and an exec()
// that resolves null stands for "the game changed since it was read" (0).
const mockCasEval = async (opts: { keys: string[]; arguments: string[] }): Promise<number> => {
    const [key] = opts.keys;
    const [, json, fallbackTtl] = opts.arguments;
    const ttl = await mockRedis.ttl(key);
    mockMulti.set(key, json, { EX: ttl > 0 ? ttl : Number(fallbackTtl) });
    return (await mockMulti.exec()) === null ? 0 : 1;
};
const mockRedisFacade = new Proxy(mockRedis, {
    get(target, prop) {
        if (prop !== 'eval') return target[prop as keyof typeof target];
        return (script: string, opts: { keys: string[]; arguments: string[] }) =>
            script === require('../../scripts').COMPARE_AND_SET_GAME_SCRIPT
                ? mockCasEval(opts)
                : target.eval(script, opts);
    },
});

jest.mock('../../config/redis', () => ({
    getRedis: () => mockRedisFacade,
}));

// Mock logger
const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

jest.mock('../../utils/logger', () => mockLogger);

// Now require the focused modules and gameService
const {
    validateCardIndex,
    validateRevealPreconditions,
    executeCardReveal,
    determineRevealOutcome,
    switchTurn,
    buildRevealResult,
    getGameStateForPlayer,
} = require('../../services/game/revealEngine');
const {
    createGame,
    getGame,
    revealCard,
    endTurn,
    forfeitGame,
    cleanupGame,
    pauseGame,
    resumeGame,
} = require('../../services/gameService');

describe('validateCardIndex', () => {
    test('accepts valid indices 0-24', () => {
        for (let i = 0; i < BOARD_SIZE; i++) {
            expect(() => validateCardIndex(i)).not.toThrow();
        }
    });

    test('rejects negative indices', () => {
        expect(() => validateCardIndex(-1)).toThrow();
        expect(() => validateCardIndex(-100)).toThrow();
    });

    test('rejects indices >= BOARD_SIZE', () => {
        expect(() => validateCardIndex(25)).toThrow();
        expect(() => validateCardIndex(100)).toThrow();
    });

    test('rejects non-integer values', () => {
        expect(() => validateCardIndex(1.5)).toThrow();
        expect(() => validateCardIndex(2.999)).toThrow();
    });

    test('rejects non-number types', () => {
        expect(() => validateCardIndex('5')).toThrow();
        expect(() => validateCardIndex(null)).toThrow();
        expect(() => validateCardIndex(undefined)).toThrow();
        expect(() => validateCardIndex({})).toThrow();
    });

    test('rejects NaN and Infinity', () => {
        expect(() => validateCardIndex(NaN)).toThrow();
        expect(() => validateCardIndex(Infinity)).toThrow();
        expect(() => validateCardIndex(-Infinity)).toThrow();
    });

    test('error has correct code', () => {
        try {
            validateCardIndex(-1);
        } catch (error) {
            expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
        }
    });
});

describe('validateRevealPreconditions', () => {
    const createMockGame = (overrides = {}) => ({
        gameOver: false,
        currentClue: { word: 'TEST', number: 2 },
        guessesAllowed: 3,
        guessesUsed: 0,
        revealed: Array(BOARD_SIZE).fill(false),
        ...overrides,
    });

    test('passes with valid game state', () => {
        const game = createMockGame();
        expect(() => validateRevealPreconditions(game, 0)).not.toThrow();
    });

    test('rejects when game is over', () => {
        const game = createMockGame({ gameOver: true });
        expect(() => validateRevealPreconditions(game, 0)).toThrow();

        try {
            validateRevealPreconditions(game, 0);
        } catch (error) {
            expect(error.code).toBe(ERROR_CODES.GAME_OVER);
        }
    });

    test('rejects reveal when no clue has been given this turn', () => {
        const game = createMockGame({ currentClue: null, guessesAllowed: 0 });
        expect(() => validateRevealPreconditions(game, 0)).toThrow();

        try {
            validateRevealPreconditions(game, 0);
        } catch (error) {
            expect(error.code).toBe(ERROR_CODES.NO_CLUE_GIVEN);
        }
    });

    test('allows reveal when a real clue-number-0 grants unlimited guesses', () => {
        const game = createMockGame({ currentClue: { word: 'TEST', number: 0 }, guessesAllowed: 0, guessesUsed: 10 });
        expect(() => validateRevealPreconditions(game, 0)).not.toThrow();
    });

    test('rejects when max guesses reached', () => {
        const game = createMockGame({ guessesAllowed: 3, guessesUsed: 3 });
        expect(() => validateRevealPreconditions(game, 0)).toThrow();

        try {
            validateRevealPreconditions(game, 0);
        } catch (error) {
            expect(error.code).toBe(ERROR_CODES.INVALID_INPUT);
            expect(error.message).toContain('guesses');
        }
    });

    test('allows unlimited guesses when guessesAllowed is 0', () => {
        const game = createMockGame({ guessesAllowed: 0, guessesUsed: 10 });
        expect(() => validateRevealPreconditions(game, 0)).not.toThrow();
    });

    test('rejects already revealed card', () => {
        const revealed = Array(BOARD_SIZE).fill(false);
        revealed[5] = true;
        const game = createMockGame({ revealed });

        expect(() => validateRevealPreconditions(game, 5)).toThrow();

        try {
            validateRevealPreconditions(game, 5);
        } catch (error) {
            expect(error.code).toBe(ERROR_CODES.CARD_ALREADY_REVEALED);
        }
    });
});

describe('executeCardReveal', () => {
    const createMockGame = (overrides = {}) => ({
        revealed: Array(BOARD_SIZE).fill(false),
        types: ['red', 'blue', 'neutral', 'assassin', ...Array(21).fill('neutral')],
        redScore: 0,
        blueScore: 0,
        guessesUsed: 0,
        ...overrides,
    });

    test('reveals card and returns type', () => {
        const game = createMockGame();
        const type = executeCardReveal(game, 0);

        expect(type).toBe('red');
        expect(game.revealed[0]).toBe(true);
    });

    test('increments red score for red card', () => {
        const game = createMockGame();
        executeCardReveal(game, 0);

        expect(game.redScore).toBe(1);
        expect(game.blueScore).toBe(0);
    });

    test('increments blue score for blue card', () => {
        const game = createMockGame();
        executeCardReveal(game, 1);

        expect(game.blueScore).toBe(1);
        expect(game.redScore).toBe(0);
    });

    test('does not change score for neutral card', () => {
        const game = createMockGame();
        executeCardReveal(game, 2);

        expect(game.redScore).toBe(0);
        expect(game.blueScore).toBe(0);
    });

    test('does not change score for assassin card', () => {
        const game = createMockGame();
        executeCardReveal(game, 3);

        expect(game.redScore).toBe(0);
        expect(game.blueScore).toBe(0);
    });

    test('increments guessesUsed', () => {
        const game = createMockGame({ guessesUsed: 1 });
        executeCardReveal(game, 0);

        expect(game.guessesUsed).toBe(2);
    });

    test('handles undefined guessesUsed', () => {
        const game: any = createMockGame();
        delete game.guessesUsed;

        executeCardReveal(game, 0);
        expect(game.guessesUsed).toBe(1);
    });
});

describe('determineRevealOutcome', () => {
    const createMockGame = (overrides = {}) => ({
        gameOver: false,
        winner: null,
        redScore: 0,
        blueScore: 0,
        redTotal: 9,
        blueTotal: 8,
        currentTurn: 'red',
        guessesUsed: 1,
        guessesAllowed: 3,
        ...overrides,
    });

    test('assassin ends game, other team wins', () => {
        const game = createMockGame({ currentTurn: 'red' });
        const outcome = determineRevealOutcome(game, 'assassin', 'red');

        expect(game.gameOver).toBe(true);
        expect(game.winner).toBe('blue');
        expect(outcome.turnEnded).toBe(true);
        expect(outcome.endReason).toBe('assassin');
    });

    test('assassin - blue revealing loses to red', () => {
        const game = createMockGame({ currentTurn: 'blue' });
        const _outcome = determineRevealOutcome(game, 'assassin', 'blue');

        expect(game.winner).toBe('red');
    });

    test('red wins by completing all cards', () => {
        const game = createMockGame({ redScore: 9, redTotal: 9 });
        const outcome = determineRevealOutcome(game, 'red', 'red');

        expect(game.gameOver).toBe(true);
        expect(game.winner).toBe('red');
        expect(outcome.endReason).toBe('completed');
    });

    test('blue wins by completing all cards', () => {
        const game = createMockGame({ blueScore: 8, blueTotal: 8 });
        const outcome = determineRevealOutcome(game, 'blue', 'blue');

        expect(game.gameOver).toBe(true);
        expect(game.winner).toBe('blue');
        expect(outcome.endReason).toBe('completed');
    });

    test('wrong guess ends turn', () => {
        const game = createMockGame({ currentTurn: 'red' });
        const outcome = determineRevealOutcome(game, 'blue', 'red');

        expect(game.gameOver).toBe(false);
        expect(game.currentTurn).toBe('blue');
        expect(outcome.turnEnded).toBe(true);
    });

    test('neutral card ends turn', () => {
        const game = createMockGame({ currentTurn: 'red' });
        const outcome = determineRevealOutcome(game, 'neutral', 'red');

        expect(game.currentTurn).toBe('blue');
        expect(outcome.turnEnded).toBe(true);
    });

    test('correct guess continues turn', () => {
        const game = createMockGame({ currentTurn: 'red', guessesUsed: 1, guessesAllowed: 3 });
        const outcome = determineRevealOutcome(game, 'red', 'red');

        expect(game.currentTurn).toBe('red');
        expect(outcome.turnEnded).toBe(false);
    });

    test('max guesses reached ends turn', () => {
        const game = createMockGame({ currentTurn: 'red', guessesUsed: 3, guessesAllowed: 3 });
        const outcome = determineRevealOutcome(game, 'red', 'red');

        expect(game.currentTurn).toBe('blue');
        expect(outcome.turnEnded).toBe(true);
        expect(outcome.endReason).toBe('maxGuesses');
    });

    test('unlimited guesses (guessesAllowed=0) allows continuing', () => {
        const game = createMockGame({ currentTurn: 'red', guessesUsed: 10, guessesAllowed: 0 });
        const outcome = determineRevealOutcome(game, 'red', 'red');

        expect(game.currentTurn).toBe('red');
        expect(outcome.turnEnded).toBe(false);
    });
});

describe('switchTurn', () => {
    test('switches from red to blue', () => {
        const game = {
            currentTurn: 'red',
            currentClue: { word: 'TEST', number: 2 },
            guessesUsed: 2,
            guessesAllowed: 3,
        };

        switchTurn(game);

        expect(game.currentTurn).toBe('blue');
        expect(game.currentClue).toBeNull();
        expect(game.guessesUsed).toBe(0);
        expect(game.guessesAllowed).toBe(0);
    });

    test('switches from blue to red', () => {
        const game = {
            currentTurn: 'blue',
            currentClue: { word: 'OTHER', number: 1 },
            guessesUsed: 1,
            guessesAllowed: 2,
        };

        switchTurn(game);

        expect(game.currentTurn).toBe('red');
        expect(game.currentClue).toBeNull();
    });
});

describe('buildRevealResult', () => {
    test('builds complete result object', () => {
        const game = {
            words: ['APPLE', 'BANANA', 'CHERRY'],
            redScore: 3,
            blueScore: 2,
            currentTurn: 'blue',
            guessesUsed: 1,
            guessesAllowed: 3,
            gameOver: false,
            winner: null,
            types: ['red', 'blue', 'neutral'],
        };

        const outcome = { turnEnded: false, endReason: null };
        const result = buildRevealResult(game, 0, 'red', outcome);

        expect(result).toEqual({
            index: 0,
            type: 'red',
            word: 'APPLE',
            redScore: 3,
            blueScore: 2,
            currentTurn: 'blue',
            guessesUsed: 1,
            guessesAllowed: 3,
            turnEnded: false,
            gameOver: false,
            winner: null,
            endReason: null,
            allTypes: null,
        });
    });

    test('includes allTypes when game is over', () => {
        const game = {
            words: ['APPLE'],
            redScore: 9,
            blueScore: 8,
            currentTurn: 'red',
            guessesUsed: 1,
            guessesAllowed: 3,
            gameOver: true,
            winner: 'red',
            types: ['red', 'blue', 'neutral'],
        };

        const outcome = { turnEnded: true, endReason: 'completed' };
        const result = buildRevealResult(game, 0, 'red', outcome);

        expect(result.allTypes).toEqual(['red', 'blue', 'neutral']);
    });
});

describe('Game State Edge Cases', () => {
    test('executeCardReveal handles multiple reveals correctly', () => {
        const game = {
            revealed: Array(25).fill(false),
            types: Array(9).fill('red').concat(Array(8).fill('blue'), Array(7).fill('neutral'), ['assassin']),
            redScore: 0,
            blueScore: 0,
            guessesUsed: 0,
        };

        // Reveal multiple red cards
        executeCardReveal(game, 0);
        executeCardReveal(game, 1);
        executeCardReveal(game, 2);

        expect(game.redScore).toBe(3);
        expect(game.guessesUsed).toBe(3);
        expect(game.revealed[0]).toBe(true);
        expect(game.revealed[1]).toBe(true);
        expect(game.revealed[2]).toBe(true);
        expect(game.revealed[3]).toBe(false);
    });

    test('determineRevealOutcome handles edge case of exact total match', () => {
        // Game where red needs exactly 1 more card
        const game = {
            gameOver: false,
            winner: null,
            redScore: 8,
            blueScore: 7,
            redTotal: 9,
            blueTotal: 8,
            currentTurn: 'red',
            guessesUsed: 1,
            guessesAllowed: 3,
        };

        // Red reveals their last card
        game.redScore = 9;
        const _outcome = determineRevealOutcome(game, 'red', 'red');

        expect(game.gameOver).toBe(true);
        expect(game.winner).toBe('red');
    });
});

// =============================================================================
// Async Game Service Tests - Redis-backed operations
// =============================================================================

// generateSeed tests are in gameService.test.ts (returns string, length, uniqueness, charset)

describe('createGame', () => {
    beforeEach(() => {
        mockRedis.set.mockResolvedValue('OK');
        mockRedis.eval.mockResolvedValue(1);
        // FIX: createGame now verifies room exists before creating game
        // First call: game existence check (null = no game), second call: room check (room data)
        const defaultRoomData = JSON.stringify({ code: 'TEST', status: 'waiting' });
        mockRedis.get.mockImplementation((key) => {
            if (key.includes(':game')) return Promise.resolve(null); // No existing game
            if (key.startsWith('room:')) return Promise.resolve(defaultRoomData); // Room exists
            return Promise.resolve(null);
        });
        mockRedis.expire.mockResolvedValue(1);
    });

    test('creates a game with default words', async () => {
        const game = await createGame('TEST01');

        expect(game).toHaveProperty('id');
        expect(game).toHaveProperty('seed');
        expect(game.words.length).toBe(BOARD_SIZE);
        expect(game.types.length).toBe(BOARD_SIZE);
        expect(game.revealed.length).toBe(BOARD_SIZE);
        expect(game.revealed.every((r) => r === false)).toBe(true);
        expect(game.gameOver).toBe(false);
        expect(game.winner).toBeNull();
        expect(game.currentClue).toBeNull();
        expect(game.stateVersion).toBe(1);

        // Verify Redis was called
        expect(mockRedis.set).toHaveBeenCalled();
    });

    test('creates a game with custom word list (direct)', async () => {
        const customWords = Array.from({ length: 30 }, (_, i) => `WORD${i}`);
        const game = await createGame('TEST02', { wordList: customWords });

        expect(game.words.length).toBe(BOARD_SIZE);
        // Words should be uppercased
        expect(game.words.every((w) => w === w.toUpperCase())).toBe(true);
        expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('custom words'));
    });

    test('records wordListId/wordListName provenance when a custom list is used', async () => {
        const customWords = Array.from({ length: 30 }, (_, i) => `WORD${i}`);
        const game = await createGame('TEST02B', {
            wordList: customWords,
            wordListId: 'wl_scifi',
            wordListName: 'Sci-Fi Words',
        });

        expect(game.wordListId).toBe('wl_scifi');
        expect(game.wordListName).toBe('Sci-Fi Words');
    });

    test('does NOT record provenance when the custom list is rejected and defaults are used', async () => {
        // Too small → falls back to default words, so stamping the provenance would lie.
        const game = await createGame('TEST02C', {
            wordList: ['ONE', 'TWO', 'THREE'],
            wordListId: 'wl_scifi',
            wordListName: 'Sci-Fi Words',
        });

        expect(game.wordListId).toBeNull();
        expect(game.wordListName).toBeNull();
    });

    test('leaves provenance null for a default-words game', async () => {
        const game = await createGame('TEST02D');
        expect(game.wordListId).toBeNull();
        expect(game.wordListName).toBeNull();
    });

    test('creates a game with custom word list with duplicates', async () => {
        // Word list with duplicates and whitespace
        const customWords = [
            'WORD1',
            'word1',
            'WORD1',
            ' word2 ',
            'WORD3',
            'word4',
            'word5',
            ...Array.from({ length: 25 }, (_, i) => `UNIQUE${i}`),
        ];
        const game = await createGame('TEST03', { wordList: customWords });

        // Should deduplicate and clean
        expect(game.words.length).toBe(BOARD_SIZE);
    });

    test('falls back to default when custom word list is too small', async () => {
        const smallList = ['WORD1', 'WORD2', 'WORD3'];
        const game = await createGame('TEST04', { wordList: smallList });

        // When list is too small from the start (< BOARD_SIZE), it silently falls back to default
        // No warning is logged because the initial length check fails
        expect(game.words.length).toBe(BOARD_SIZE);
        // The words should come from DEFAULT_WORDS since small list was rejected
        expect(DEFAULT_WORDS).toContain(game.words[0]);
    });

    test('falls back to default when custom word list too small after cleaning', async () => {
        // List looks big enough but has duplicates
        const listWithDuplicates = Array.from({ length: 30 }, () => 'SAME');
        const _game = await createGame('TEST05', { wordList: listWithDuplicates });

        // Should fall back to default words (only 1 unique word)
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('too small after cleaning'));
    });

    test('updates room status when room data exists', async () => {
        const roomData = JSON.stringify({ code: 'TEST09', status: 'waiting', players: [] });
        // FIX: Updated for new room check at game creation
        // Order: getGame (null), preCheckRoomData (room exists), persistGameState via Lua
        mockRedis.get.mockImplementation((key) => {
            if (key.includes(':game')) return Promise.resolve(null); // No existing game
            if (key.startsWith('room:')) return Promise.resolve(roomData); // Room exists
            return Promise.resolve(null);
        });

        await createGame('TEST09');

        // set is called 1 time (lock acquisition); game + room persist is now atomic via eval (Lua)
        expect(mockRedis.set).toHaveBeenCalledTimes(1);
        // persistGameState + lock release both use eval
        expect(mockRedis.eval).toHaveBeenCalled();
    });

    test('handles corrupted room data gracefully', async () => {
        // persistGameState now atomically writes game + room status + player TTL via Lua.
        // If the Lua script fails persistently (e.g., corrupted room data), game creation fails.
        const roomData = JSON.stringify({ code: 'TEST10', status: 'waiting' });
        mockRedis.get.mockImplementation((key) => {
            if (key.includes(':game')) return Promise.resolve(null); // No existing game
            if (key.startsWith('room:')) return Promise.resolve(roomData); // Room exists
            return Promise.resolve(null);
        });
        // Simulate persistent Lua script failure (e.g., corrupted room data in Redis)
        // Must reject for all retry attempts (initial + 2 retries = 3 total) + lock release
        mockRedis.eval
            .mockRejectedValueOnce(new Error('ERR Error running script: cjson.decode failed'))
            .mockRejectedValueOnce(new Error('ERR Error running script: cjson.decode failed'))
            .mockRejectedValueOnce(new Error('ERR Error running script: cjson.decode failed'));

        await expect(createGame('TEST10')).rejects.toThrow();

        // The retry mechanism should have logged the failures
        expect(mockLogger.warn).toHaveBeenCalled();
    });
});

describe('getGame', () => {
    beforeEach(() => {
        // FIX: Reset the mock implementation to avoid leaking from createGame tests
        mockRedis.get.mockReset();
    });

    test('returns null when no game exists', async () => {
        mockRedis.get.mockResolvedValue(null);

        const result = await getGame('NONEXISTENT');

        expect(result).toBeNull();
    });

    test('returns game when it exists', async () => {
        const gameData = {
            id: 'test-id',
            seed: 'test-seed',
            words: ['WORD1', 'WORD2'],
            types: ['red', 'blue'],
            revealed: [false, false],
            currentTurn: 'red',
            redScore: 0,
            blueScore: 0,
            redTotal: 1,
            blueTotal: 1,
            gameOver: false,
        };
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));

        const result = await getGame('TEST01');

        expect(result).toEqual(gameData);
    });

    test('throws on corrupted game data and cleans up', async () => {
        mockRedis.get.mockResolvedValue('invalid-json{corrupted');

        await expect(getGame('CORRUPT')).rejects.toThrow('Game data corrupted');
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Corrupted game data'));
        // Should delete corrupted data
        expect(mockRedis.del).toHaveBeenCalledWith('room:CORRUPT:game');
    });
});

describe('getGameStateForPlayer', () => {
    const mockGame = {
        id: 'game-1',
        words: DEFAULT_WORDS.slice(0, 25),
        types: [...Array(9).fill('red'), ...Array(8).fill('blue'), ...Array(7).fill('neutral'), 'assassin'],
        revealed: Array(25).fill(false),
        currentTurn: 'red',
        redScore: 0,
        blueScore: 0,
        redTotal: 9,
        blueTotal: 8,
        gameOver: false,
        winner: null,
        currentClue: null,
        guessesUsed: 0,
        guessesAllowed: 0,
        clues: [],
        history: [],
    };

    test('spymaster sees all types', () => {
        const player = { role: 'spymaster', team: 'red' };
        const state = getGameStateForPlayer(mockGame, player);

        expect(state.types).toEqual(mockGame.types);
    });

    test('clicker only sees revealed types', () => {
        const game = { ...mockGame, revealed: [true, false, false, ...Array(22).fill(false)] };
        const player = { role: 'clicker', team: 'red' };
        const state = getGameStateForPlayer(game, player);

        expect(state.types[0]).toBe('red'); // Revealed card shows type
        expect(state.types[1]).toBeNull(); // Unrevealed card hidden
    });

    test('all types visible when game is over', () => {
        const game = { ...mockGame, gameOver: true, winner: 'red' };
        const player = { role: 'clicker', team: 'blue' };
        const state = getGameStateForPlayer(game, player);

        expect(state.types).toEqual(mockGame.types);
    });

    test('observer sees all types like a spymaster (full unmasked board)', () => {
        const game = { ...mockGame, revealed: [true, false, false, ...Array(22).fill(false)] };
        const player = { role: 'observer', team: null };
        const state = getGameStateForPlayer(game, player);

        expect(state.types).toEqual(mockGame.types); // unmasked, even unrevealed
    });

    test('advisor only sees revealed types (masked, like a clicker)', () => {
        const game = { ...mockGame, revealed: [true, false, false, ...Array(22).fill(false)] };
        const player = { role: 'advisor', team: 'red' };
        const state = getGameStateForPlayer(game, player);

        expect(state.types[0]).toBe('red'); // revealed card shows type
        expect(state.types[1]).toBeNull(); // unrevealed hidden — advisor guesses like a clicker
    });

    describe('match mode cardScores visibility', () => {
        const matchGame = {
            ...mockGame,
            gameMode: 'match',
            cardScores: [1, 2, 3, 1, -1, 1, 1, 0, 1, 2, 1, 1, 1, -1, 1, 1, 3, 1, 1, 0, 1, 1, 1, 1, -3],
            revealedBy: Array(25).fill(null),
            matchRound: 1,
            redMatchScore: 0,
            blueMatchScore: 0,
            roundHistory: [],
            matchOver: false,
            matchWinner: null,
        };

        test('spymaster sees all card scores', () => {
            const player = { role: 'spymaster', team: 'red' };
            const state = getGameStateForPlayer(matchGame, player);

            expect(state.cardScores).toEqual(matchGame.cardScores);
        });

        test('clicker only sees revealed card scores', () => {
            const game = { ...matchGame, revealed: [true, false, false, ...Array(22).fill(false)] };
            const player = { role: 'clicker', team: 'red' };
            const state = getGameStateForPlayer(game, player);

            expect(state.cardScores[0]).toBe(1); // Revealed card shows score
            expect(state.cardScores[1]).toBeNull(); // Unrevealed card hidden
        });

        test('all card scores visible when game is over', () => {
            const game = { ...matchGame, gameOver: true, winner: 'red' };
            const player = { role: 'clicker', team: 'blue' };
            const state = getGameStateForPlayer(game, player);

            expect(state.cardScores).toEqual(matchGame.cardScores);
        });

        test('spectator only sees revealed card scores', () => {
            const player = { role: 'spectator', team: null };
            const state = getGameStateForPlayer(matchGame, player);

            // All unrevealed → all null
            expect(state.cardScores.every((s: number | null) => s === null)).toBe(true);
        });

        test('non-match mode game does not include cardScores', () => {
            const player = { role: 'spymaster', team: 'red' };
            const state = getGameStateForPlayer(mockGame, player);

            expect(state.cardScores).toBeUndefined();
        });
    });
});

describe('revealCard Lua error mapping', () => {
    beforeEach(() => {
        // Lock acquisition succeeds by default
        mockRedis.set.mockResolvedValue('OK');
    });

    test('successfully reveals card via Lua script', async () => {
        const luaResult = {
            success: true,
            index: 5,
            type: 'red',
            word: 'APPLE',
            redScore: 1,
            blueScore: 0,
            currentTurn: 'red',
            guessesUsed: 1,
            guessesAllowed: 3,
            turnEnded: false,
            gameOver: false,
            winner: null,
            endReason: null,
            allTypes: null,
        };
        mockRedis.eval.mockResolvedValue(JSON.stringify(luaResult));

        const result = await revealCard('TEST01', 5, 'Player1');

        expect(result).toMatchObject({ index: 5, type: 'red', word: 'APPLE' });
        expect(mockRedis.eval).toHaveBeenCalled();
    });

    test('handles NO_GAME error from Lua script', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'NO_GAME' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.GAME_NOT_STARTED,
            message: 'No active game',
        });
    });

    test('handles GAME_OVER error from Lua script', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'GAME_OVER' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.GAME_OVER,
            message: 'Game is already over',
        });
    });

    test('handles NO_GUESSES error from Lua script', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'NO_GUESSES' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.INVALID_INPUT,
            message: 'No guesses remaining this turn',
        });
    });

    test('handles ALREADY_REVEALED error from Lua script', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'ALREADY_REVEALED' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.CARD_ALREADY_REVEALED,
            message: 'Card already revealed',
        });
    });

    test('handles NO_CLUE_GIVEN error from Lua script', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'NO_CLUE_GIVEN' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.NO_CLUE_GIVEN,
            message: 'Wait for a clue before revealing a card',
        });
    });

    test('throws ServerError on unknown Lua error code', async () => {
        mockRedis.set.mockResolvedValueOnce('OK'); // Lock
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'UNKNOWN_ERROR' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.SERVER_ERROR,
        });
    });

    test('rejects invalid card index before calling Redis', async () => {
        await expect(revealCard('TEST01', -1)).rejects.toMatchObject({
            code: ERROR_CODES.INVALID_INPUT,
        });

        // Lock should still be acquired, but eval should not be called for invalid index
        // (validateCardIndex throws before Lua script runs)
    });
});

describe('revealCard', () => {
    beforeEach(() => {
        // Reset all mock implementations to their defaults
        mockRedis.set.mockReset().mockResolvedValue('OK');
        mockRedis.del.mockReset().mockResolvedValue(1);
        mockRedis.watch.mockReset().mockResolvedValue('OK');
        mockRedis.unwatch.mockReset().mockResolvedValue('OK');
        mockRedis.eval.mockReset();
        mockRedis.get.mockReset();
        mockMulti.exec.mockReset().mockResolvedValue(mockMultiResult);
    });

    test('uses optimized Lua script path successfully', async () => {
        mockRedis.set.mockResolvedValueOnce('OK'); // Lock acquisition
        const luaResult = {
            success: true,
            index: 5,
            type: 'red',
            word: 'APPLE',
            redScore: 1,
            blueScore: 0,
            currentTurn: 'red',
            guessesUsed: 1,
            guessesAllowed: 3,
            turnEnded: false,
            gameOver: false,
            winner: null,
            endReason: null,
            allTypes: null,
        };
        mockRedis.eval.mockResolvedValue(JSON.stringify(luaResult));

        const result = await revealCard('TEST01', 5, 'Player1');

        expect(result).toMatchObject({ index: 5, type: 'red', word: 'APPLE' });
        // Lock released via owner-verified eval (RELEASE_LOCK_SCRIPT)
        expect(mockRedis.eval).toHaveBeenCalledTimes(2); // Lua reveal + lock release
    });

    test('fails when lock cannot be acquired', async () => {
        // All set calls return null — withLock retries exhaust and throw
        const origSet = mockRedis.set;
        mockRedis.set = jest.fn().mockResolvedValue(null);

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.SERVER_ERROR,
            message: expect.stringContaining('Failed to acquire lock'),
        });

        mockRedis.set = origSet;
    }, 30000);

    test('propagates game logic errors from Lua script', async () => {
        mockRedis.set.mockResolvedValueOnce('OK'); // Lock acquired
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'GAME_OVER' }));

        await expect(revealCard('TEST01', 5)).rejects.toMatchObject({
            code: ERROR_CODES.GAME_OVER,
            message: 'Game is already over',
        });
    });

    test('releases lock even on error', async () => {
        mockRedis.set.mockResolvedValueOnce('OK'); // Lock acquired
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'GAME_OVER' }));

        try {
            await revealCard('TEST01', 5);
        } catch {
            // Expected error
        }

        // Lock released via owner-verified eval (RELEASE_LOCK_SCRIPT)
        expect(mockRedis.eval).toHaveBeenCalled();
    });

    test('logs error when lock release fails', async () => {
        mockRedis.set.mockResolvedValueOnce('OK'); // Lock acquired
        const luaResult = {
            success: true,
            index: 5,
            type: 'red',
            word: 'APPLE',
            redScore: 1,
            blueScore: 0,
            currentTurn: 'red',
            guessesUsed: 1,
            guessesAllowed: 3,
            turnEnded: false,
            gameOver: false,
            winner: null,
            endReason: null,
            allTypes: null,
        };
        // First eval: Lua reveal succeeds. Second eval: lock release fails.
        mockRedis.eval.mockResolvedValueOnce(JSON.stringify(luaResult)).mockRejectedValueOnce(new Error('Redis down'));

        await revealCard('TEST01', 5);

        expect(mockLogger.error).toHaveBeenCalledWith(
            'Lock release error',
            expect.objectContaining({
                error: 'Redis down',
            })
        );
    });
});

describe('endTurn', () => {
    beforeEach(() => {
        mockRedis.eval.mockReset();
    });

    test('successfully ends turn via Lua', async () => {
        const luaResult = { currentTurn: 'blue', previousTurn: 'red' };
        mockRedis.eval.mockResolvedValue(JSON.stringify(luaResult));

        const result = await endTurn('TEST01', 'Player1');

        expect(result).toEqual({ currentTurn: 'blue', previousTurn: 'red' });
    });

    test('switches from blue to red', async () => {
        const luaResult = { currentTurn: 'red', previousTurn: 'blue' };
        mockRedis.eval.mockResolvedValue(JSON.stringify(luaResult));

        const result = await endTurn('TEST01');

        expect(result.currentTurn).toBe('red');
        expect(result.previousTurn).toBe('blue');
    });

    test('rejects when no game exists', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'NO_GAME' }));

        await expect(endTurn('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_NOT_STARTED,
        });
    });

    test('rejects when game is over', async () => {
        mockRedis.eval.mockResolvedValue(JSON.stringify({ error: 'GAME_OVER' }));

        await expect(endTurn('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_OVER,
        });
    });
});

describe('forfeitGame', () => {
    beforeEach(() => {
        mockRedis.watch.mockReset().mockResolvedValue('OK');
        mockRedis.unwatch.mockReset().mockResolvedValue('OK');
        mockRedis.del.mockReset().mockResolvedValue(1);
        mockRedis.get.mockReset();
        mockMulti.exec.mockReset().mockResolvedValue(mockMultiResult);
    });

    const createMockGameData = (overrides = {}) => ({
        id: 'game-1',
        seed: 'test-seed',
        words: DEFAULT_WORDS.slice(0, 25),
        types: [...Array(9).fill('red'), ...Array(8).fill('blue'), ...Array(7).fill('neutral'), 'assassin'],
        revealed: Array(25).fill(false),
        currentTurn: 'red',
        redScore: 3,
        blueScore: 2,
        redTotal: 9,
        blueTotal: 8,
        gameOver: false,
        winner: null,
        currentClue: null,
        guessesUsed: 0,
        guessesAllowed: 0,
        clues: [],
        history: [],
        stateVersion: 1,
        ...overrides,
    });

    test('successfully forfeits game - red forfeits, blue wins', async () => {
        const gameData = createMockGameData({ currentTurn: 'red' });
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));

        const result = await forfeitGame('TEST01');

        expect(result).toMatchObject({
            winner: 'blue',
            forfeitingTeam: 'red',
            allTypes: expect.any(Array),
        });
    });

    test('successfully forfeits game - blue forfeits, red wins', async () => {
        const gameData = createMockGameData({ currentTurn: 'blue' });
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));

        const result = await forfeitGame('TEST01');

        expect(result).toMatchObject({
            winner: 'red',
            forfeitingTeam: 'blue',
        });
    });

    test('rejects when no game exists', async () => {
        mockRedis.get.mockResolvedValue(null);

        await expect(forfeitGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_NOT_STARTED,
        });
    });

    test('rejects when game data is corrupted', async () => {
        mockRedis.get.mockResolvedValue('invalid-json');

        await expect(forfeitGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.SERVER_ERROR,
            message: expect.stringContaining('corrupted'),
        });
    });

    test('rejects when game is already over', async () => {
        const gameData = createMockGameData({ gameOver: true, winner: 'red' });
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));

        await expect(forfeitGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_OVER,
        });
    });

    test('rejects when the game is paused (A5 — no Lua backstop on forfeit)', async () => {
        const gameData = createMockGameData({ paused: true });
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));

        await expect(forfeitGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_PAUSED,
        });
    });

    test('retries on concurrent modification', async () => {
        const gameData = createMockGameData();
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));
        mockMulti.exec.mockResolvedValueOnce(null).mockResolvedValueOnce(mockMultiResult);

        const result = await forfeitGame('TEST01');

        expect(result.winner).toBe('blue');
        expect(mockMulti.exec).toHaveBeenCalledTimes(2);
    });

    test('fails after max retries', async () => {
        const gameData = createMockGameData();
        mockRedis.get.mockResolvedValue(JSON.stringify(gameData));
        mockMulti.exec.mockResolvedValue(null);

        await expect(forfeitGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.SERVER_ERROR,
            message: expect.stringContaining('concurrent modifications'),
        });
    });
});

describe('cleanupGame', () => {
    beforeEach(() => {
        mockRedis.del.mockResolvedValue(1);
    });

    test('deletes game data from Redis', async () => {
        await cleanupGame('TEST01');

        expect(mockRedis.del).toHaveBeenCalledWith('room:TEST01:game');
        expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('cleaned up'));
    });
});

describe('pauseGame / resumeGame', () => {
    const createMockGameData = (overrides = {}) => ({
        id: 'game-1',
        seed: 'test-seed',
        words: DEFAULT_WORDS.slice(0, 25),
        types: [...Array(9).fill('red'), ...Array(8).fill('blue'), ...Array(7).fill('neutral'), 'assassin'],
        revealed: Array(25).fill(false),
        currentTurn: 'red',
        redScore: 3,
        blueScore: 2,
        redTotal: 9,
        blueTotal: 8,
        gameOver: false,
        winner: null,
        currentClue: null,
        guessesUsed: 0,
        guessesAllowed: 0,
        clues: [],
        history: [],
        stateVersion: 1,
        paused: false,
        ...overrides,
    });

    beforeEach(() => {
        mockRedis.set.mockReset().mockResolvedValue('OK'); // default: lock acquires
        mockRedis.watch.mockReset().mockResolvedValue('OK');
        mockRedis.unwatch.mockReset().mockResolvedValue('OK');
        mockRedis.eval.mockReset().mockResolvedValue(1); // lock release script
        mockRedis.get.mockReset();
        mockRedis.ttl.mockReset().mockResolvedValue(3600);
        mockMulti.exec.mockReset().mockResolvedValue(mockMultiResult);
    });

    test('pauseGame persists paused=true and preserves TTL via EX', async () => {
        mockRedis.get.mockResolvedValue(JSON.stringify(createMockGameData({ paused: false })));

        await pauseGame('TEST01');

        // Multi.set called with paused=true and EX using the existing TTL
        expect(mockMulti.set).toHaveBeenCalledWith(
            'room:TEST01:game',
            expect.stringContaining('"paused":true'),
            expect.objectContaining({ EX: 3600 })
        );
    });

    test('pauseGame rejects when game is already over', async () => {
        mockRedis.get.mockResolvedValue(JSON.stringify(createMockGameData({ gameOver: true })));

        await expect(pauseGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_OVER,
        });
        expect(mockMulti.set).not.toHaveBeenCalled();
    });

    test('pauseGame rejects when no game exists', async () => {
        mockRedis.get.mockResolvedValue(null);

        await expect(pauseGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_NOT_STARTED,
        });
    });

    test('pauseGame retries on optimistic-lock failure (MULTI returns null)', async () => {
        mockRedis.get.mockResolvedValue(JSON.stringify(createMockGameData()));
        // First exec races (returns null), second succeeds
        mockMulti.exec.mockResolvedValueOnce(null).mockResolvedValueOnce(mockMultiResult);

        await pauseGame('TEST01');

        expect(mockMulti.exec).toHaveBeenCalledTimes(2);
    });

    test('pauseGame falls back to REDIS_TTL.ROOM when current TTL is missing', async () => {
        mockRedis.get.mockResolvedValue(JSON.stringify(createMockGameData()));
        mockRedis.ttl.mockResolvedValue(-1); // no TTL on the key

        await pauseGame('TEST01');

        const setArgs = mockMulti.set.mock.calls[0];
        expect(setArgs[2]).toEqual(expect.objectContaining({ EX: expect.any(Number) }));
        // Never SET without EX (that would make the key permanent)
        expect(setArgs[2].EX).toBeGreaterThan(0);
    });

    test('resumeGame persists paused=false and preserves TTL', async () => {
        mockRedis.get.mockResolvedValue(JSON.stringify(createMockGameData({ paused: true })));

        await resumeGame('TEST01');

        expect(mockMulti.set).toHaveBeenCalledWith(
            'room:TEST01:game',
            expect.stringContaining('"paused":false'),
            expect.objectContaining({ EX: 3600 })
        );
    });

    test('resumeGame rejects when no game exists', async () => {
        mockRedis.get.mockResolvedValue(null);

        await expect(resumeGame('TEST01')).rejects.toMatchObject({
            code: ERROR_CODES.GAME_NOT_STARTED,
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
