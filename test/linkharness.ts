import { IrcServer } from '../src/core/server.ts';
import { configSchema, type Config } from '../src/config/schema.ts';
import { parseMessage } from '../src/core/message.ts';
import type { LinkTransport } from '../src/core/link/transport.ts';
import type { RemoteInfo, Transport, TransportKind } from '../src/core/transport.ts';
import type { LinkSession } from '../src/core/link/session.ts';

/**
 * Two servers wired together in memory.
 *
 * Link delivery is synchronous — a line handed to one side is applied on the
 * other before `send` returns. That makes convergence assertable without
 * timers, at the cost of not exercising interleaving; the real WebSocket test
 * covers that.
 */

class FakeClientTransport implements Transport {
  readonly id: string;
  readonly kind: TransportKind = 'tcp';
  readonly remote: RemoteInfo = { ip: '127.0.0.1', port: 50000, secure: false };
  readonly localPort = 6667;
  readonly lines: string[] = [];
  #closed = false;

  constructor(id: string) {
    this.id = id;
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(line: string): void {
    this.lines.push(line);
  }

  close(): void {
    this.#closed = true;
  }
}

/** A link transport that hands lines straight to its counterpart. */
class PipeTransport implements LinkTransport {
  readonly id: string;
  readonly description: string;
  readonly sent: string[] = [];

  peer: PipeTransport | undefined;
  onLine: ((line: string) => void) | undefined;
  #closed = false;
  /** When true, lines are queued instead of delivered — used to simulate a split. */
  severed = false;

  constructor(id: string, description: string) {
    this.id = id;
    this.description = description;
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(line: string): void {
    this.sent.push(line);
    if (this.#closed || this.severed) return;
    this.peer?.onLine?.(line);
  }

  close(): void {
    this.#closed = true;
  }
}

export interface LinkTestClient {
  send(line: string): void | Promise<void>;
  readonly lines: string[];
  of(command: string): string[];
  saw(text: string): boolean;
  reset(): void;
}

export interface LinkedNode {
  server: IrcServer;
  session: LinkSession | undefined;
  connect(id: string): LinkTestClient;
  register(nick: string, options?: { caps?: string[] }): LinkTestClient;
  /** Every P10 line this node has written to its link. */
  linkSent(): string[];
}

export interface LinkHarness {
  a: LinkedNode;
  b: LinkedNode;
  /** Completes the handshake and both bursts. */
  link(): void;
  /** Drops the link as if the connection died. */
  split(reason?: string): void;
  /**
   * Stops delivery in both directions without closing anything, simulating a
   * half-open connection — the case TCP alone cannot detect and the one
   * keepalive exists for.
   */
  stall(): void;
  advance(ms: number): void;
}

const SECRET = 'x'.repeat(40);

function makeNode(
  name: string,
  numeric: string,
  peerName: string,
  peerNumeric: string,
  now: () => number,
  overrides?: Partial<Config>,
): IrcServer {
  const config = configSchema.parse({
    server: { name, numeric, description: `${name} test`, network: 'TestNet' },
    listeners: [{ type: 'tcp', port: 6667 }],
    motd: { lines: ['Test MOTD'] },
    // The url is required for role 'uplink' but unused here — the pipe
    // transport is wired directly rather than dialled.
    links: [
      {
        name: peerName,
        numeric: peerNumeric,
        role: 'uplink',
        url: `wss://${peerName}/link`,
        secret: SECRET,
      },
    ],
    ...overrides,
  });

  return new IrcServer({ config, now, motd: config.motd.lines, links: true });
}

export function createLinkHarness(): LinkHarness {
  let clock = 1_700_000_000_000;
  const now = (): number => clock;

  const serverA = makeNode('irc.a.test', 'AA', 'irc.b.test', 'AB', now);
  const serverB = makeNode('irc.b.test', 'AB', 'irc.a.test', 'AA', now);

  const pipeA = new PipeTransport('link-a', 'pipe->b');
  const pipeB = new PipeTransport('link-b', 'pipe->a');
  pipeA.peer = pipeB;
  pipeB.peer = pipeA;

  const node = (server: IrcServer, pipe: PipeTransport): Omit<LinkedNode, 'session'> => ({
    server,
    linkSent: () => pipe.sent,
    connect(id: string): LinkTestClient {
      const transport = new FakeClientTransport(id);
      server.connect(transport);
      return {
        lines: transport.lines,
        send: (line: string) => server.handleLine(transport, line),
        of: (command: string) =>
          transport.lines.filter((line) => parseMessage(line)?.command === command.toUpperCase()),
        saw: (text: string) => transport.lines.some((line) => line.includes(text)),
        reset: () => {
          transport.lines.length = 0;
        },
      };
    },
    register(nick: string, options: { caps?: string[] } = {}): LinkTestClient {
      const client = this.connect(nick);
      if (options.caps) {
        client.send('CAP LS 302');
        client.send(`CAP REQ :${options.caps.join(' ')}`);
      }
      client.send(`NICK ${nick}`);
      client.send(`USER ${nick} 0 * :${nick} Tester`);
      if (options.caps) client.send('CAP END');
      return client;
    },
  });

  const a = node(serverA, pipeA) as LinkedNode;
  const b = node(serverB, pipeB) as LinkedNode;

  return {
    a,
    b,
    link() {
      // B listens, A dials — matching how a leaf connects to its uplink.
      const sessionB = serverB.links!.attach(pipeB, 'inbound');
      const sessionA = serverA.links!.attach(pipeA, 'outbound', 'irc.b.test');

      // Both directions must be wired before either side speaks.
      pipeB.onLine = (line) => serverB.links!.handleLine(sessionB, line);
      pipeA.onLine = (line) => serverA.links!.handleLine(sessionA, line);

      a.session = sessionA;
      b.session = sessionB;

      serverA.links!.beginHandshake(sessionA);
    },
    split(reason = 'Connection reset') {
      pipeA.severed = true;
      pipeB.severed = true;
      if (a.session) serverA.links!.detach(a.session, reason);
      if (b.session) serverB.links!.detach(b.session, reason);
    },
    stall() {
      // Nothing is closed and no teardown runs: to both ends the link still
      // looks open, exactly as a half-open TCP connection does.
      pipeA.severed = true;
      pipeB.severed = true;
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}
