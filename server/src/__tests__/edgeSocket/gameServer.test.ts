/**
 * The whole multiplayer stack the Cloudflare GameServer Durable Object will run,
 * in Node: socket.io-client players → WebSocket → EdgeEngine → real Socket.io
 * server → the unchanged socket handlers and services → the Redis emulator.
 * Four players create and join a room, take seats, start a game, give a clue,
 * reveal and end the turn; every client sees the broadcasts, and the game state
 * lives in the emulator keyspace (and survives a persistence round trip).
 */
import type { AddressInfo } from 'net';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { EdgeGameServer } from '../../edgeSocket/gameServer';

import { io as connect } from 'socket.io-client';
import { WebSocketServer } from 'ws';

import { startEdgeGameServer, stopEdgeGameServer } from '../../edgeSocket/gameServer';
import { flushStore, loadStore } from '../../redisEmulator/persistence';
import * as timerService from '../../services/timerService';

interface Player {
    name: string;
    socket: ClientSocket;
    events: Array<[string, unknown]>;
}

let server: EdgeGameServer;
let wss: WebSocketServer;
let url: string;
const players: Player[] = [];

function waitFor<T = Record<string, unknown>>(p: Player, event: string, timeoutMs = 4000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${p.name}: no ${event}`)), timeoutMs);
        p.socket.once(event, (data: T) => {
            clearTimeout(timer);
            resolve(data);
        });
    });
}

async function join(name: string): Promise<Player> {
    const socket = connect(url, { transports: ['websocket'], reconnection: false, forceNew: true });
    const p: Player = { name, socket, events: [] };
    socket.onAny((event: string, data: unknown) => p.events.push([event, data]));
    players.push(p);
    await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('connect_error', reject);
    });
    return p;
}

beforeAll(async () => {
    server = startEdgeGameServer();
    wss = new WebSocketServer({ port: 0 });
    wss.on('connection', (ws, req) => {
        const conn = server.engine.accept(
            { send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) },
            { url: req.url ?? '/', headers: req.headers as Record<string, string>, secure: false },
            '198.51.100.9'
        );
        ws.on('message', (data, isBinary) => conn.onFrame(isBinary ? new Uint8Array(data as Buffer) : String(data)));
        ws.on('close', () => conn.onWireClose());
    });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    url = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
});

afterAll(async () => {
    for (const p of players) p.socket.disconnect();
    timerService.cleanupAllTimers();
    await stopEdgeGameServer();
    await new Promise<void>((r) => wss.close(() => r()));
});

describe('edge game server', () => {
    it('plays a turn end to end through the real handlers on the emulator', async () => {
        const host = await join('Ana');
        host.socket.emit('room:create', { roomId: 'edge-room', settings: { nickname: 'Ana', gameMode: 'classic' } });
        const created = await waitFor<{ room: { code: string }; sessionToken?: string }>(host, 'room:created');
        expect(created.room.code).toBe('edge-room');

        const others: Player[] = [];
        for (const name of ['Ben', 'Cy', 'Dee']) {
            const p = await join(name);
            p.socket.emit('room:join', { roomId: 'edge-room', nickname: name });
            await waitFor(p, 'room:joined');
            others.push(p);
        }
        const [ben, cy, dee] = others as [Player, Player, Player];
        const seats: Array<[Player, string, string]> = [
            [host, 'red', 'spymaster'],
            [ben, 'red', 'clicker'],
            [cy, 'blue', 'spymaster'],
            [dee, 'blue', 'clicker'],
        ];
        for (const [p, team, role] of seats) {
            p.socket.emit('player:setTeamRole', { team, role });
            await waitFor(p, 'player:updated');
        }

        host.socket.emit('game:start', {});
        const started = await waitFor<{ game: { currentTurn: string; types?: string[] } }>(host, 'game:started');
        await Promise.all(
            others.map((p) => (p.events.some(([e]) => e === 'game:started') ? null : waitFor(p, 'game:started')))
        );
        // Spymasters see the key; clickers don't.
        expect(started.game.types).toHaveLength(25);

        const turn = started.game.currentTurn;
        const [spymaster, clicker] = turn === 'red' ? [host, ben] : [cy, dee];
        spymaster.socket.emit('game:clue', { word: 'ORBIT', number: 1 });
        const clue = await waitFor<{ word: string }>(clicker, 'game:clueGiven');
        expect(clue.word).toBe('ORBIT');

        const types = started.game.types as string[];
        const own = types.findIndex((t) => t === turn);
        clicker.socket.emit('game:reveal', { index: own });
        const revealed = await Promise.all(
            players.map((p) => waitFor<{ index: number; type: string }>(p, 'game:cardRevealed'))
        );
        expect(revealed.map((r) => [r.index, r.type])).toEqual(players.map(() => [own, turn]));

        clicker.socket.emit('game:endTurn', {});
        const ended = await waitFor<{ currentTurn: string }>(host, 'game:turnEnded');
        expect(ended.currentTurn).not.toBe(turn);

        // A wrong-turn reveal is refused with the usual error event.
        clicker.socket.emit('game:reveal', { index: types.findIndex((t) => t === 'neutral') });
        const err = await waitFor<{ code: string }>(clicker, 'game:error');
        expect(err.code).toBeTruthy();

        // The state is in the emulator keyspace and round-trips through storage.
        const game = JSON.parse(String(await server.redis.get('room:edge-room:game'))) as { revealed: boolean[] };
        expect(game.revealed[own]).toBe(true);
        const saved = new Map<string, unknown>();
        await flushStore(server.redis.store, {
            list: () => Promise.resolve(new Map()),
            put: (e) => Promise.resolve(void Object.entries(e).forEach(([k, v]) => saved.set(k, v))),
            delete: () => Promise.resolve(0),
        });
        const reloaded = await loadStore({
            list: <T>() => Promise.resolve(saved as Map<string, T>),
            put: () => Promise.resolve(),
            delete: () => Promise.resolve(0),
        });
        expect(reloaded.get('room:edge-room:game')).toBe(server.redis.store.get('room:edge-room:game'));
    }, 30000);
});
