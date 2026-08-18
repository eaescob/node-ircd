import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { normalizeIp } from './socket.ts';
import { resolveClientIp, resolveSecure } from './proxy.ts';
import type { Listener } from './listeners.ts';
import type { IrcServer } from '../../core/server.ts';
import type { ListenerConfig } from '../../config/schema.ts';
import type { RemoteInfo, Transport } from '../../core/transport.ts';

/**
 * The IRCv3 WebSocket subprotocols. `text.ircv3.net` carries UTF-8 text frames;
 * `binary.ircv3.net` carries the same bytes in binary frames for clients that
 * want to handle encoding themselves.
 */
const TEXT_SUBPROTOCOL = 'text.ircv3.net';
const BINARY_SUBPROTOCOL = 'binary.ircv3.net';

let nextId = 0;

/**
 * One WebSocket frame carries exactly one IRC message, with no trailing CRLF.
 * This is the part of the WS binding clients actually depend on — a server that
 * sends CRLF-joined batches inside a single frame breaks every web client.
 */
class WebSocketTransport implements Transport {
  readonly id = `ws-${++nextId}`;
  readonly kind = 'ws' as const;
  readonly remote: RemoteInfo;
  readonly localPort: number;

  #socket: WebSocket;
  #binary: boolean;
  #closed = false;

  constructor(socket: WebSocket, remote: RemoteInfo, localPort: number, binary: boolean) {
    this.#socket = socket;
    this.remote = remote;
    this.localPort = localPort;
    this.#binary = binary;
  }

  get closed(): boolean {
    return this.#closed || this.#socket.readyState > 1; // CLOSING or CLOSED
  }

  send(line: string): void {
    if (this.closed) return;
    this.#socket.send(this.#binary ? Buffer.from(line, 'utf8') : line);
  }

  close(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    // 1000 (normal) with the quit reason; browsers surface this to the page.
    this.#socket.close(1000, (reason ?? 'Closing link').slice(0, 120));
  }
}

export async function startWebSocketListener(
  server: IrcServer,
  config: Extract<ListenerConfig, { type: 'ws' }>,
): Promise<Listener> {
  const http: HttpServer = config.tls
    ? createHttpsServer({
        cert: await readFile(config.tls.cert),
        key: await readFile(config.tls.key),
        minVersion: 'TLSv1.2',
      })
    : createHttpServer();

  // A plain GET is answered rather than left hanging, so health checks (and
  // anyone who opens the URL in a browser) get something intelligible.
  http.on('request', (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    res.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' });
    res.end(`This endpoint speaks IRC over WebSocket at ${config.path}\n`);
  });

  const wss = new WebSocketServer({
    server: http,
    path: config.path,
    handleProtocols: (protocols: Set<string>) => {
      if (protocols.has(TEXT_SUBPROTOCOL)) return TEXT_SUBPROTOCOL;
      if (protocols.has(BINARY_SUBPROTOCOL)) return BINARY_SUBPROTOCOL;
      // Clients that offer nothing still work; they just get text frames.
      return false;
    },
    maxPayload: server.config.limits.recvQueueBytes,
  });

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    const peerIp = normalizeIp(request.socket.remoteAddress ?? '0.0.0.0');
    const remote: RemoteInfo = {
      ip: resolveClientIp(request.headers, peerIp, config.trustedProxies),
      port: request.socket.remotePort ?? 0,
      secure: config.tls !== undefined || resolveSecure(request.headers, peerIp, config.trustedProxies),
    };

    const transport = new WebSocketTransport(
      socket,
      remote,
      config.port,
      socket.protocol === BINARY_SUBPROTOCOL,
    );

    server.connect(transport);

    socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');

      // A tolerant client may still send CRLF, and some send several messages
      // in one frame despite the spec; both are accepted.
      for (const line of text.split(/\r?\n/)) {
        if (line === '') continue;
        server.handleLine(transport, line);
        if (transport.closed) return;
      }
    });

    socket.on('error', () => server.disconnect(transport, 'Connection reset by peer'));
    socket.on('close', () => server.disconnect(transport, 'Connection closed'));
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
    description: `ws${config.tls ? 's' : ''} ${config.host}:${config.port}${config.path}`,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close(() => http.close(() => resolve()));
      }),
  };
}
