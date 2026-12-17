/**
 * Twins of revealCard.lua, submitClue.lua and endTurn.lua: the Redis-facing
 * shell (argument defaults, key read, TTL-preserving write, reply encoding)
 * around the pure ops in services/game/gameOps.ts.
 */
import type { GameState, Team } from '../../types';
import type { LuaTwin } from './types';

import { encodeResult, errorReply, saveKeepingTtl, serverNowMs, toNumber } from './types';
import { endTurnOp, revealCardOp, submitClueOp, type GameOpContext } from '../../services/game/gameOps';

const BOARD_SIZE = 25;

function positive(n: number | null, fallback: number): number {
    return n === null || n < 1 ? fallback : n;
}

/** GET + decode the game, or the script's error reply. */
function loadGame(store: Parameters<LuaTwin>[0], key: string): GameState | string {
    const raw = store.get(key);
    if (raw === null) return errorReply('NO_GAME');
    try {
        return JSON.parse(raw) as GameState;
    } catch {
        return errorReply('CORRUPTED_DATA');
    }
}

// KEYS[1] game · ARGV: index, timestamp, nickname, maxHistory, playerTeam, defaultTtl
export const revealCardTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const index = toNumber(argv[0]);
    const timestamp = toNumber(argv[1]) ?? serverNowMs(store);
    const ctx: GameOpContext = {
        player: argv[2] ?? '',
        timestamp,
        maxHistoryEntries: positive(toNumber(argv[3]), 100),
        expectedTeam: (argv[4] ?? '') as Team | '',
    };
    const defaultTtl = positive(toNumber(argv[5]), 86400);
    if (index === null || index < 0 || index >= BOARD_SIZE) return errorReply('INVALID_INDEX');

    const ttl = store.ttl(key);
    const game = loadGame(store, key);
    if (typeof game === 'string') return game;

    const res = revealCardOp(game, index, ctx);
    if (!res.ok) return errorReply(res.error);
    saveKeepingTtl(store, key, game, ttl, defaultTtl);

    const r = res.result;
    const reply: Record<string, unknown> = {
        success: true,
        index: r.index,
        type: r.type,
        word: r.word,
        redScore: r.redScore,
        blueScore: r.blueScore,
        currentTurn: r.currentTurn,
        guessesUsed: r.guessesUsed,
        guessesAllowed: r.guessesAllowed,
        turnEnded: r.turnEnded,
        gameOver: r.gameOver,
        winner: r.winner,
        endReason: r.endReason,
        allTypes: r.gameOver ? game.types : null,
    };
    if (game.gameMode === 'duet') {
        reply['timerTokens'] = game.timerTokens;
        reply['greenFound'] = game.greenFound;
        if (game.gameOver && game.duetTypes) reply['allDuetTypes'] = game.duetTypes;
    }
    if (game.gameMode === 'match' && game.cardScores) {
        reply['cardScore'] = game.cardScores[index];
        reply['redMatchScore'] = game.redMatchScore ?? 0;
        reply['blueMatchScore'] = game.blueMatchScore ?? 0;
    }
    return encodeResult(reply);
};

// KEYS[1] game · ARGV: nickname, timestamp, maxHistory, expectedTeam, defaultTtl
export const endTurnTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const ctx: GameOpContext = {
        player: argv[0] ?? '',
        timestamp: toNumber(argv[1]) ?? serverNowMs(store),
        maxHistoryEntries: positive(toNumber(argv[2]), 100),
        expectedTeam: (argv[3] ?? '') as Team | '',
    };
    const defaultTtl = positive(toNumber(argv[4]), 86400);

    const ttl = store.ttl(key);
    const game = loadGame(store, key);
    if (typeof game === 'string') return game;

    const res = endTurnOp(game, ctx);
    if (!res.ok) return errorReply(res.error);
    saveKeepingTtl(store, key, game, ttl, defaultTtl);
    return encodeResult({ success: true, ...res.result });
};

// KEYS[1] game · ARGV: word, number, spymaster, expectedTeam, timestamp, maxHistory, defaultTtl
export const submitClueTwin: LuaTwin = (store, keys, argv) => {
    const key = keys[0] as string;
    const word = argv[0] ?? '';
    const number = toNumber(argv[1]) ?? 0;
    const ctx: GameOpContext = {
        player: argv[2] ?? '',
        expectedTeam: (argv[3] ?? '') as Team | '',
        timestamp: toNumber(argv[4]) ?? serverNowMs(store),
        maxHistoryEntries: positive(toNumber(argv[5]), 100),
    };
    const defaultTtl = positive(toNumber(argv[6]), 86400);

    const ttl = store.ttl(key);
    const game = loadGame(store, key);
    if (typeof game === 'string') return game;

    const res = submitClueOp(game, word, number, ctx);
    if (!res.ok) return errorReply(res.error);
    saveKeepingTtl(store, key, game, ttl, defaultTtl);
    return encodeResult({ success: true, ...res.result });
};
