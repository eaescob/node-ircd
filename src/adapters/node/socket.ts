import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { LineBuffer, type RemoteInfo, type Transport, type TransportKind } from '../../core/transport.ts';
import type { IrcServer } from '../../core/server.ts';

let nextId = 0;

/**
 * Wraps a Node stream socket as a core `Transport`.
 *
 * Shared by the TCP and TLS listeners, which differ only in how the socket is
 * created — once established, a TLSSocket is a Socket.
 */
export class SocketTransport implements Transport {
  readonly id = `sock-${++nextId}`;
  readonly kind: TransportKind;
  readonly remote: RemoteInfo;
  readonly localPort: number;

  #socket: Socket;
  #closed = false;

  constructor(socket: Socket, kind: TransportKind, localPort: number) {
    this.#socket = socket;
    this.kind = kind;
    this.localPort = localPort;
    this.remote = {
      ip: normalizeIp(socket.remoteAddress ?? '0.0.0.0'),
      port: socket.remotePort ?? 0,
      secure: kind === 'tls',
    };
  }

  get closed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  send(line: string): void {
    if (this.closed) return;
    this.#socket.write(`${line}\r\n`);
  }

  close(_reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    // `end` flushes anything already queued (notably the ERROR line) before
    // the FIN, unlike `destroy`.
    this.#socket.end();
    // Backstop for a peer that never acknowledges the close.
    const timer = setTimeout(() => this.#socket.destroy(), 5000);
    timer.unref();
  }
}

/** Wires a socket to the server: framing, limits, and lifecycle. */
export function attachSocket(server: IrcServer, socket: Socket, kind: TransportKind, localPort: number): void {
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 60_000);

  const transport = new SocketTransport(socket, kind, localPort);
  const buffer = new LineBuffer(server.config.limits.recvQueueBytes);

  server.connect(transport);

  socket.on('data', (chunk: Buffer) => {
    for (const line of buffer.push(chunk)) {
      server.handleLine(transport, line);
      if (transport.closed) return;
    }

    if (buffer.overflow) {
      const user = server.userFor(transport);
      if (user) server.quit(user, 'Excess flood', 'Excess flood');
      else socket.destroy();
    }
  });

  socket.on('error', () => {
    // A reset mid-write is routine; treat it as a disconnect, not a crash.
    server.disconnect(transport, 'Connection reset by peer');
    socket.destroy();
  });

  socket.on('close', () => {
    server.disconnect(transport, 'Connection closed');
  });
}

/** Node reports IPv4-mapped IPv6 addresses as ::ffff:1.2.3.4; show the IPv4 form. */
export function normalizeIp(address: string): string {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

export function isTlsSocket(socket: Socket): socket is TLSSocket {
  return 'encrypted' in socket;
}
