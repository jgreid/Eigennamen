/**
 * The unchanged services on the Redis emulator (redisEmulator/client.ts), the
 * way the Cloudflare GameServer Durable Object will run them. One scripted room
 * lifecycle (create, join, teams and roles, a seat conflict, bots, a game with
 * clues/reveals/end turn, pause, the turn timer, host hand-off on leave) runs
 * through the real services twice: on real Redis and on the emulator. Every
 * step's outcome and the final keyspace must match, after masking the values
 * that are random or clock-derived (UUIDs, tokens, timestamps).
 */
process.env['REDIS_URL'] = 'memory';

import type { RedisClient } from '../../types/redis';

import { EmulatedRedisClient } from '../../redisEmulator/client';
import { flushStore, loadStore } from '../../redisEmulator/persistence';
import { dumpEmu, dumpReal, keyspaceCanon } from '../helpers/twinParity';

const mockBackend: { client: RedisClient | null } = { client: null };

jest.mock('../../config/redis', () => {
    const actual = jest.requireActual('../../config/redis');
    return {
        ...actual,
        getRedis: () => mockBackend.client ?? actual.getRedis(),
    };
});

import { connectRedis, disconnectRedis } from '../../config/redis';
import * as roomService from '../../services/roomService';
import * as playerService from '../../services/playerService';
import * as gameService from '../../services/gameService';
import * as timerService from '../../services/timerService';
import * as botService from '../../services/botService';
import { joinRoom, leaveRoom } from '../../services/room/membership';
import { setRole, setTeam } from '../../services/player/mutations';
import { getRedis as getAppRedis } from '../../config/redis';

const CONNECT_TIMEOUT_MS = 20000;
const ROOM = 'emuroom'; // room codes are stored normalized (lowercase)

type Trace = Array<[string, unknown]>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Mask values that legitimately differ between two runs. */
function mask(value: unknown): unknown {
    if (typeof value === 'string') {
        if (UUID.test(value)) return value.replace(new RegExp(UUID.source, 'gi'), '<uuid>');
        if (/^[0-9a-f]{32,}$/i.test(value)) return '<token>';
        if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return '<iso>';
        return value;
    }
    if (Array.isArray(value)) return value.map(mask);
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([k, v]) => [
                mask(k) as string,
                k === 'seed' && typeof v === 'number' ? '<random seed>' : mask(v),
            ])
        );
    }
    // Epoch milliseconds (now, or now + a TTL such as a room's expiresAt).
    if (typeof value === 'number' && value > 1.5e12 && value < 4e12) return '<ms>';
    return value;
}

async function step(trace: Trace, name: string, fn: () => Promise<unknown>): Promise<unknown> {
    try {
        const out = await fn();
        trace.push([name, mask(JSON.parse(JSON.stringify(out ?? null)))]);
        return out;
    } catch (err) {
        const e = err as { code?: string; message?: string };
        trace.push([name, { error: e.code ?? e.message }]);
        return undefined;
    }
}

async function scenario(): Promise<Trace> {
    const t: Trace = [];
    await step(t, 'create', () => roomService.createRoom(ROOM, 'host', { nickname: 'Host' }));
    await step(t, 'create again', () => roomService.createRoom(ROOM, 'other', { nickname: 'Other' }));
    for (const [sid, nick] of [
        ['p2', 'Bea'],
        ['p3', 'Cy'],
        ['p4', 'Di'],
    ] as const) {
        await step(t, `join ${sid}`, () => joinRoom(ROOM, sid, nick));
    }
    await step(t, 'join twice', () => joinRoom(ROOM, 'p2', 'Bea'));
    await step(t, 'team host', () => setTeam('host', 'red'));
    await step(t, 'team p2', () => setTeam('p2', 'red'));
    await step(t, 'team p3', () => setTeam('p3', 'blue'));
    await step(t, 'team p4', () => setTeam('p4', 'blue'));
    await step(t, 'role host', () => setRole('host', 'spymaster'));
    await step(t, 'role p2 taken', () => setRole('p2', 'spymaster'));
    await step(t, 'role p2', () => setRole('p2', 'clicker'));
    await step(t, 'role p3', () => setRole('p3', 'spymaster'));
    await step(t, 'role p4', () => setRole('p4', 'clicker'));
    await step(t, 'team switch would empty', () => setTeam('p4', 'red', true));
    await step(t, 'nickname', () => playerService.updatePlayer('p2', { nickname: 'Bea2' }));
    await step(t, 'bot', () =>
        botService.addBot(ROOM, {
            team: 'red',
            role: 'advisor',
            strategyId: 'randomSpymaster',
            skillPreset: 'intermediate',
            nickname: 'Robo',
        })
    );
    await step(t, 'settings', () => roomService.updateSettings(ROOM, 'host', { turnTimer: 90 }));

    await step(t, 'game', () => gameService.createGame(ROOM, { seed: 'emulator-scenario' }));
    for (let turn = 0; turn < 6; turn++) {
        const game = await gameService.getGame(ROOM);
        if (!game || game.gameOver) break;
        const team = game.currentTurn;
        await step(t, `clue ${turn}`, () => gameService.submitClue(ROOM, team, `WORD${turn}`, 2, 'sm'));
        const own = game.types.findIndex((ty, i) => ty === team && !game.revealed[i]);
        await step(t, `reveal own ${turn}`, () => gameService.revealCard(ROOM, own, 'clk', team));
        await step(t, `reveal again ${turn}`, () => gameService.revealCard(ROOM, own, 'clk', team));
        const after = await gameService.getGame(ROOM);
        if (!after || after.gameOver) break;
        if (turn % 2 === 0) {
            const neutral = after.types.findIndex((ty, i) => ty === 'neutral' && !after.revealed[i]);
            await step(t, `reveal neutral ${turn}`, () => gameService.revealCard(ROOM, neutral, 'clk', team));
        } else {
            await step(t, `end turn ${turn}`, () => gameService.endTurn(ROOM, 'clk', team));
        }
    }
    await step(t, 'pause', () => gameService.pauseGame(ROOM));
    await step(t, 'end turn while paused', async () => {
        const g = await gameService.getGame(ROOM);
        return gameService.endTurn(ROOM, 'clk', g?.currentTurn ?? '');
    });
    await step(t, 'resume', () => gameService.resumeGame(ROOM));

    await step(t, 'timer start', () => timerService.startTimer(ROOM, 60));
    await step(t, 'timer pause', () => timerService.pauseTimer(ROOM));
    await step(t, 'timer status paused', () => timerService.getTimerStatus(ROOM));
    await step(t, 'timer resume', () => timerService.resumeTimer(ROOM));
    await step(t, 'timer add', () => timerService.addTime(ROOM, 30));
    await step(t, 'timer status', () => timerService.getTimerStatus(ROOM));
    await step(t, 'timer stop', () => timerService.stopTimer(ROOM));

    await step(t, 'socket map', () => playerService.setSocketMapping('p3', 'sock-p3', '10.0.0.3'));
    await step(t, 'leave p4', () => leaveRoom(ROOM, 'p4'));
    await step(t, 'leave host', () => leaveRoom(ROOM, 'host'));
    await step(t, 'room', () => roomService.getRoom(ROOM));
    await step(t, 'players', () => playerService.getPlayersInRoom(ROOM));
    return t;
}

describe('services run identically on the Redis emulator and on real Redis', () => {
    beforeAll(async () => {
        await connectRedis();
    }, CONNECT_TIMEOUT_MS);

    afterAll(async () => {
        timerService.cleanupAllTimers();
        await disconnectRedis();
    }, CONNECT_TIMEOUT_MS);

    it('same step outcomes and same final keyspace', async () => {
        const real = getAppRedis() as unknown as { flushDb(): Promise<unknown> };
        await real.flushDb();
        mockBackend.client = null;
        const realTrace = await scenario();
        timerService.cleanupAllTimers();
        const realKeys = keyspaceCanon(await dumpReal(getAppRedis(), '*'));

        const emulator = new EmulatedRedisClient();
        mockBackend.client = emulator;
        const emuTrace = await scenario();
        timerService.cleanupAllTimers();
        const emuKeys = keyspaceCanon(dumpEmu(emulator.store, '*'));
        mockBackend.client = null;

        // The Durable Object's write-through storage round-trips the whole keyspace.
        const saved = new Map<string, unknown>();
        await flushStore(emulator.store, {
            list: () => Promise.resolve(new Map()),
            put: (entries) => Promise.resolve(void Object.entries(entries).forEach(([k, v]) => saved.set(k, v))),
            delete: (keys) => Promise.resolve(keys.filter((k) => saved.delete(k)).length),
        });
        const reloaded = await loadStore({
            list: <T>() => Promise.resolve(new Map(JSON.parse(JSON.stringify([...saved])) as Array<[string, T]>)),
            put: () => Promise.resolve(),
            delete: () => Promise.resolve(0),
        });
        expect(keyspaceCanon(dumpEmu(reloaded, '*'))).toEqual(emuKeys);

        // Sanity: the scenario exercised the interesting paths on real Redis.
        if (process.env['EMU_TRACE'])
            console.log(JSON.stringify(realTrace, null, 1), JSON.stringify(emuTrace, null, 1));
        const outcomes = new Map(realTrace);
        expect(outcomes.get('role p2 taken')).toEqual({ error: expect.any(String) });
        expect(outcomes.get('reveal again 0')).toEqual({ error: expect.any(String) });
        expect(outcomes.get('end turn while paused')).toEqual({ error: expect.any(String) });

        for (let i = 0; i < Math.max(realTrace.length, emuTrace.length); i++) {
            expect([i, emuTrace[i]]).toEqual([i, realTrace[i]]);
        }
        expect(mask(emuKeys)).toEqual(mask(realKeys));
    }, 60000);
});
