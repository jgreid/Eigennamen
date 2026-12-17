/**
 * EdgeEngine (edgeSocket/engine.ts) under the real Socket.io server, talking to
 * the real socket.io-client over a real WebSocket: the browser's code path,
 * with a `ws` server standing in for the Durable Object's WebSocket.
 */
import type { AddressInfo } from 'net';
import type { Socket as ServerSocket } from 'socket.io';

import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import WebSocket, { WebSocketServer } from 'ws';

import { EdgeEngine } from '../../edgeSocket/engine';

interface Harness {
    io: Server;
    engine: EdgeEngine;
    url: string;
    clients: ClientSocket[];
    close(): Promise<void>;
}

async function start(opts = { pingInterval: 200, pingTimeout: 100, maxPayload: 10_000 }): Promise<Harness> {
    const engine = new EdgeEngine(opts);
    const io = new Server({ connectionStateRecovery: { maxDisconnectionDuration: 1000 } });
    io.bind(engine as never);
    const wss = new WebSocketServer({ port: 0 });
    wss.on('connection', (ws, req) => {
        const conn = engine.accept(
            { send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) },
            {
                url: req.url ?? '/',
                headers: req.headers as Record<string, string>,
                secure: false,
            },
            '203.0.113.7'
        );
        ws.on('message', (data, isBinary) => conn.onFrame(isBinary ? new Uint8Array(data as Buffer) : String(data)));
        ws.on('close', () => conn.onWireClose());
    });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const url = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const clients: ClientSocket[] = [];
    return {
        io,
        engine,
        url,
        clients,
        close: async () => {
            for (const c of clients) c.disconnect();
            await io.close();
            await new Promise<void>((r) => wss.close(() => r()));
        },
    };
}

function client(h: Harness, auth: Record<string, unknown> = {}): ClientSocket {
    const c = connect(h.url, { transports: ['websocket'], auth, reconnection: false, forceNew: true });
    h.clients.push(c);
    return c;
}

const once = <T = unknown>(emitter: { once(ev: string, fn: (...a: never[]) => void): unknown }, ev: string) =>
    new Promise<T>((resolve) => emitter.once(ev, ((...args: unknown[]) => resolve(args[0] as T)) as never));

describe('EdgeEngine with Socket.io', () => {
    let h: Harness;
    afterEach(async () => {
        await h?.close();
    });

    it('connects, passes auth/headers/address to the handshake, and acks', async () => {
        h = await start();
        const seen = new Promise<ServerSocket>((resolve) => h.io.on('connection', resolve));
        h.io.on('connection', (s) => s.on('echo', (x: unknown, ack: (y: unknown) => void) => ack({ got: x })));
        const c = client(h, { sessionId: 'abc', sessionToken: 't' });
        await once(c, 'connect');
        const s = await seen;
        expect(s.handshake.auth).toEqual({ sessionId: 'abc', sessionToken: 't' });
        expect(s.handshake.address).toBe('203.0.113.7');
        expect(s.handshake.headers['host']).toMatch(/^127\.0\.0\.1:/);
        expect(s.handshake.query['EIO']).toBe('4');
        expect(s.conn.transport.name).toBe('websocket');
        await expect(c.emitWithAck('echo', 42)).resolves.toEqual({ got: 42 });
        expect(h.engine.clientsCount).toBe(1);
    });

    it('runs middleware and rejects with its error', async () => {
        h = await start();
        h.io.use((socket, next) => next(socket.handshake.auth['ok'] ? undefined : new Error('NOPE')));
        const bad = client(h, {});
        const err = await once<Error>(bad, 'connect_error');
        expect(err.message).toBe('NOPE');
        const good = client(h, { ok: true });
        await once(good, 'connect');
    });

    it('broadcasts to rooms and excludes the rest', async () => {
        h = await start();
        h.io.on('connection', (s) => {
            s.on('join', (room: string, ack: () => void) => {
                void s.join(room);
                ack();
            });
        });
        const [a, b, c] = [client(h), client(h), client(h)];
        await Promise.all([once(a, 'connect'), once(b, 'connect'), once(c, 'connect')]);
        await Promise.all([a.emitWithAck('join', 'r1'), b.emitWithAck('join', 'r1'), c.emitWithAck('join', 'r2')]);
        const got: string[] = [];
        for (const [name, sock] of [
            ['a', a],
            ['b', b],
            ['c', c],
        ] as const) {
            sock.on('news', (m: string) => got.push(`${name}:${m}`));
        }
        h.io.to('r1').emit('news', 'hi');
        await new Promise((r) => setTimeout(r, 100));
        expect(got.sort()).toEqual(['a:hi', 'b:hi']);
        expect((await h.io.in('r1').fetchSockets()).length).toBe(2);
    });

    it('reports disconnect reasons on both sides', async () => {
        h = await start();
        const serverReasons: string[] = [];
        h.io.on('connection', (s) => {
            s.on('disconnect', (reason) => serverReasons.push(reason));
            s.on('kick', () => s.disconnect(true));
        });
        const kicked = client(h);
        await once(kicked, 'connect');
        kicked.emit('kick');
        expect(await once(kicked, 'disconnect')).toBe('io server disconnect');

        const leaver = client(h);
        await once(leaver, 'connect');
        leaver.disconnect();
        await new Promise((r) => setTimeout(r, 100));
        expect(serverReasons.sort()).toEqual(['client namespace disconnect', 'server namespace disconnect']);
        expect(h.engine.clientsCount).toBe(0);
    });

    it('keeps a responsive client alive across several heartbeats', async () => {
        h = await start({ pingInterval: 50, pingTimeout: 50, maxPayload: 10_000 });
        const c = client(h);
        await once(c, 'connect');
        await new Promise((r) => setTimeout(r, 400));
        expect(c.connected).toBe(true);
    });

    it('closes a connection that stops answering pings', async () => {
        h = await start({ pingInterval: 50, pingTimeout: 50, maxPayload: 10_000 });
        const reason = new Promise<string>((resolve) =>
            h.io.on('connection', (s) => s.on('disconnect', (r) => resolve(r)))
        );
        // A raw engine.io client that connects to the namespace and then goes silent.
        const ws = new WebSocket(`${h.url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
        ws.on('message', (d) => {
            if (String(d).startsWith('0')) ws.send('40');
        });
        expect(await reason).toBe('ping timeout');
        ws.close();
    });

    it('closes on a binary frame or an oversized frame', async () => {
        h = await start({ pingInterval: 1000, pingTimeout: 1000, maxPayload: 64 });
        const reasons: string[] = [];
        h.io.on('connection', (s) => s.on('disconnect', (r) => reasons.push(r)));
        for (const payload of [Buffer.from([1, 2, 3]), '42' + JSON.stringify(['x', 'y'.repeat(100)])]) {
            const ws = new WebSocket(`${h.url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
            const closed = new Promise((r) => ws.on('close', r));
            ws.on('message', (d) => {
                if (String(d).startsWith('0')) ws.send('40');
                if (String(d).startsWith('40')) ws.send(payload);
            });
            await closed;
        }
        expect(reasons).toEqual(['transport error', 'transport error']);
    });
});
