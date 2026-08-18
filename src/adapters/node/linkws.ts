import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { IrcServer } from '../../core/server.ts';
import type { LinkSession } from '../../core/link/session.ts';
import type { LinkTransport } from '../../core/link/transport.ts';
import type { Config } from '../../config/schema.ts';
import type { Listener } from './listeners.ts';

/**
 * Server-to-server links over WebSocket, carrying P10.
 *
 * One frame is one P10 line, matching the client-side WS binding. The choice of
 * WebSocket over HTTP POST is about overhead and ordering: `ABAAA P #chan :hi`
 * is 20 bytes on a WS frame versus several hundred once HTTP headers and an
 * HMAC signature are added per event, and a single WS stream is ordered where
 * concurrent HTTP/2 POSTs are not.
 */

const SUBPROTOCOL = 'p10.ircv3.net';

let nextId = 0;

class WsLinkTransport implements LinkTransport {
  readonly id = `link-${++nextId}`;
  readonly description: string;

  #socket: WebSocket;
  #closed = false;

  constructor(socket: WebSocket, description: string) {
    this.#socket = socket;
    this.description = description;
  }

  get closed(): boolean {
    return this.#closed || this.#socket.readyState > 1;
  }

  send(line: string): void {
    if (this.closed) return;
    this.#socket.send(line);
  }

  close(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.close(1000, (reason ?? 'Link closed').slice(0, 120));
  }
}

function wire(server: IrcServer, session: LinkSession, socket: WebSocket): void {
  socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    const text = Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data).toString('utf8');

    for (const line of text.split(/\r?\n/)) {
      if (line !== '') server.links?.handleLine(session, line);
    }
  });

  const teardown = (reason: string): void => {
    server.links?.detach(session, reason);
  };

  socket.on('error', () => teardown('Link error'));
  socket.on('close', () => teardown('Link closed'));
}

/** Constant-time comparison, so a wrong secret leaks nothing through timing. */
function secretMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ------------------------------------------------------------------- inbound

export interface LinkListenerConfig {
  host: string;
  port: number;
  path: string;
  tls?: { cert: string; key: string } | undefined;
}

export async function startLinkListener(
  server: IrcServer,
  config: LinkListenerConfig,
): Promise<Listener> {
  const http: HttpServer = config.tls
    ? createHttpsServer({
        cert: await readFile(config.tls.cert),
        key: await readFile(config.tls.key),
        minVersion: 'TLSv1.2',
      })
    : createHttpServer();

  http.on('request', (_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' });
    res.end('This endpoint speaks P10 over WebSocket\n');
  });

  const wss = new WebSocketServer({
    server: http,
    path: config.path,
    handleProtocols: (protocols: Set<string>) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    // The upgrade request carries a bearer token so an unauthenticated peer is
    // rejected before it can speak P10 at all. The PASS/SERVER handshake still
    // runs afterwards — this is a gate, not a replacement for it.
    const header = request.headers['authorization'];
    const supplied = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice(7)
      : undefined;

    const authorized =
      supplied !== undefined &&
      server.config.links.some((link) => secretMatches(supplied, link.secret));

    if (!authorized) {
      socket.close(1008, 'Unauthorized');
      return;
    }

    const peer = request.socket.remoteAddress ?? 'unknown';
    const transport = new WsLinkTransport(socket, `inbound ${peer}`);
    const session = server.links?.attach(transport, 'inbound');
    if (!session) {
      socket.close(1011, 'Links are not enabled');
      return;
    }

    wire(server, session, socket);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    http.once('error', onError);
    http.listen(config.port, config.host, () => {
      http.removeListener('error', onError);
      resolve();
    });
  });

  return {
    description: `link-ws${config.tls ? 's' : ''} ${config.host}:${config.port}${config.path}`,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close(() => http.close(() => resolve()));
      }),
  };
}

// ------------------------------------------------------------------ outbound

const INITIAL_RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;

/**
 * Dials an uplink and keeps redialling with exponential backoff.
 *
 * Reconnect re-bursts from scratch rather than resuming: a link that has been
 * down for an unknown period cannot know what it missed, and a full burst is
 * the only way to be certain both sides agree.
 */
export class LinkClient {
  readonly #server: IrcServer;
  readonly #url: string;
  readonly #name: string;
  readonly #secret: string;

  #socket: WebSocket | undefined;
  #retry = INITIAL_RETRY_MS;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(server: IrcServer, options: { url: string; name: string; secret: string }) {
    this.#server = server;
    this.#url = options.url;
    this.#name = options.name;
    this.#secret = options.secret;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#socket?.close(1000, 'Shutting down');
  }

  #connect(): void {
    if (this.#stopped) return;

    const socket = new WebSocket(this.#url, [SUBPROTOCOL], {
      headers: { authorization: `Bearer ${this.#secret}` },
    });
    this.#socket = socket;

    socket.on('open', () => {
      this.#retry = INITIAL_RETRY_MS;
      const transport = new WsLinkTransport(socket, this.#url);
      const session = this.#server.links?.attach(transport, 'outbound', this.#name);
      if (!session) {
        socket.close(1011, 'Links are not enabled');
        return;
      }

      // Inbound delivery is wired before the handshake opens, so the peer's
      // reply cannot arrive before there is anything to receive it.
      wire(this.#server, session, socket);
      this.#server.links?.beginHandshake(session);
    });

    socket.on('close', () => this.#scheduleRetry());
    socket.on('error', (error: Error) => {
      console.warn(`[link] ${this.#name}: ${error.message}`);
    });
  }

  #scheduleRetry(): void {
    if (this.#stopped) return;
    const delay = this.#retry;
    this.#retry = Math.min(this.#retry * 2, MAX_RETRY_MS);
    console.log(`[link] ${this.#name} disconnected, retrying in ${Math.round(delay / 1000)}s`);
    this.#timer = setTimeout(() => this.#connect(), delay);
    this.#timer.unref();
  }
}

/** Starts an outbound client for every configured uplink that has a URL. */
export function startUplinks(server: IrcServer, config: Config): LinkClient[] {
  const clients: LinkClient[] = [];

  for (const link of config.links) {
    if (link.role !== 'uplink' || !link.url) continue;
    const client = new LinkClient(server, { url: link.url, name: link.name, secret: link.secret });
    client.start();
    clients.push(client);
  }

  return clients;
}
