/**
 * The server half of the engine.io v4 protocol over one already-open
 * WebSocket, for running the real Socket.io `Server` where there is no Node
 * HTTP server to attach to (the Cloudflare GameServer Durable Object).
 *
 * `EdgeEngine` stands in for engine.io's `Server`: Socket.io binds to it with
 * `io.bind(engine)` and receives one `EdgeEngineSocket` per accepted
 * WebSocket. Socket.io then does everything above the transport unchanged:
 * namespaces, rooms, acks, broadcasts, middleware, connection-state recovery.
 *
 * Scope is what production uses: the websocket transport only (no polling, no
 * upgrades) and text frames only (the app sends no binary payloads; a binary
 * frame closes the connection). Packet types (engine.io-protocol v4):
 * 0 open, 1 close, 2 ping, 3 pong, 4 message, 5 upgrade, 6 noop. The server
 * pings every `pingInterval` and closes the connection when no pong arrives
 * within `pingTimeout`, as engine.io does.
 */
import { EventEmitter } from 'events';

/** The part of a WebSocket the engine drives (a Durable Object WebSocket or `ws`). */
export interface WireSocket {
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export interface EdgeRequest {
    url: string;
    headers: Record<string, string>;
    /** True when the client connected over TLS (handshake.secure). */
    secure: boolean;
}

export interface EdgeEngineOptions {
    pingInterval: number;
    pingTimeout: number;
    /** Largest accepted frame in bytes (engine.io `maxHttpBufferSize`). */
    maxPayload: number;
}

type ReadyState = 'open' | 'closing' | 'closed';

let idCounter = 0;
function newId(): string {
    const random = globalThis.crypto.getRandomValues(new Uint8Array(15));
    let s = '';
    for (const b of random) s += String.fromCharCode(b);
    // engine.io ids are 20-char base64url strings; keep the shape, add a counter for uniqueness.
    return (btoa(s).replace(/\+/g, '-').replace(/\//g, '_') + (idCounter++).toString(36)).slice(-20);
}

/** One engine.io connection (what Socket.io calls `socket.conn`). */
export class EdgeEngineSocket extends EventEmitter {
    readonly id = newId();
    readonly protocol = 4;
    readyState: ReadyState = 'open';
    readonly transport = { name: 'websocket', writable: true };
    /** Shaped like the IncomingMessage fields Socket.io reads for `socket.handshake`. */
    readonly request: {
        url: string;
        headers: Record<string, string>;
        connection: { encrypted: boolean };
        _query: Record<string, string>;
    };

    private pingTimer: ReturnType<typeof setTimeout> | null = null;
    private pongTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly wire: WireSocket,
        request: EdgeRequest,
        readonly remoteAddress: string,
        private readonly opts: EdgeEngineOptions
    ) {
        super();
        const query = Object.fromEntries(new URL(request.url, 'http://edge').searchParams);
        this.request = {
            url: request.url,
            headers: request.headers,
            connection: { encrypted: request.secure },
            _query: query,
        };
        this.sendRaw(
            '0' +
                JSON.stringify({
                    sid: this.id,
                    upgrades: [],
                    pingInterval: opts.pingInterval,
                    pingTimeout: opts.pingTimeout,
                    maxPayload: opts.maxPayload,
                })
        );
        this.schedulePing();
    }

    /** Feed one incoming WebSocket frame. */
    onFrame(frame: string | ArrayBuffer | ArrayBufferView): void {
        if (this.readyState !== 'open') return;
        if (typeof frame !== 'string') {
            this.onClose('transport error', 'binary frames are not supported');
            return;
        }
        if (frame.length > this.opts.maxPayload) {
            this.onClose('transport error', 'payload too large');
            return;
        }
        switch (frame[0]) {
            case '3': // pong
                this.clearPongTimer();
                this.schedulePing();
                return;
            case '4':
                this.emit('data', frame.slice(1));
                return;
            case '1':
                this.onClose('transport close', 'client sent close');
                return;
            case '2': // a v3-style client ping; answer it
                this.sendRaw('3' + frame.slice(1));
                return;
            case '6':
                return;
            default:
                this.onClose('parse error');
        }
    }

    /** The WebSocket closed under us (client went away, network, or runtime). */
    onWireClose(): void {
        this.onClose('transport close');
    }

    /** Socket.io writes encoded packets here. */
    write(data: unknown, _opts?: unknown, callback?: () => void): this {
        if (this.readyState !== 'open') return this;
        if (typeof data !== 'string') {
            throw new Error('EdgeEngineSocket: binary packets are not supported');
        }
        this.sendRaw('4' + data);
        if (callback) queueMicrotask(callback);
        return this;
    }

    /** Server-initiated close (socket.disconnect(true), io.close()). */
    close(): this {
        if (this.readyState !== 'open') return this;
        this.readyState = 'closing';
        try {
            this.wire.close(1000, 'server close');
        } catch {
            /* already closed */
        }
        this.onClose('forced close');
        return this;
    }

    private sendRaw(packet: string): void {
        try {
            this.wire.send(packet);
        } catch {
            this.onClose('transport error', 'send failed');
        }
    }

    private schedulePing(): void {
        if (this.pingTimer) clearTimeout(this.pingTimer);
        this.pingTimer = setTimeout(() => {
            this.pingTimer = null;
            if (this.readyState !== 'open') return;
            this.sendRaw('2');
            this.pongTimer = setTimeout(() => this.onClose('ping timeout'), this.opts.pingTimeout);
        }, this.opts.pingInterval);
    }

    private clearPongTimer(): void {
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = null;
    }

    private onClose(reason: string, description?: string): void {
        if (this.readyState === 'closed') return;
        const wasOpen = this.readyState === 'open';
        this.readyState = 'closed';
        this.transport.writable = false;
        if (this.pingTimer) clearTimeout(this.pingTimer);
        this.pingTimer = null;
        this.clearPongTimer();
        if (wasOpen) {
            try {
                this.wire.close(1000, reason);
            } catch {
                /* already closed */
            }
        }
        this.emit('close', reason, description);
        this.removeAllListeners('data');
    }
}

/** Stands in for engine.io's Server; bind Socket.io to it with `io.bind(engine)`. */
export class EdgeEngine extends EventEmitter {
    private readonly sockets = new Set<EdgeEngineSocket>();

    constructor(readonly opts: EdgeEngineOptions) {
        super();
    }

    get clientsCount(): number {
        return this.sockets.size;
    }

    /** Start engine.io on an accepted WebSocket; feed its frames to `onFrame`. */
    accept(wire: WireSocket, request: EdgeRequest, remoteAddress: string): EdgeEngineSocket {
        const socket = new EdgeEngineSocket(wire, request, remoteAddress, this.opts);
        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));
        this.emit('connection', socket);
        return socket;
    }

    /** io.close() calls this. */
    close(): this {
        for (const socket of [...this.sockets]) socket.close();
        return this;
    }
}
