import { IrcServer } from '../src/core/server.ts';
import { configSchema, type Config } from '../src/config/schema.ts';
import { parseMessage } from '../src/core/message.ts';
import type { RemoteInfo, Transport, TransportKind } from '../src/core/transport.ts';
import type { SaslProvider } from '../src/core/sasl/provider.ts';

/**
 * An in-memory Transport. Because the core's entire I/O surface is the
 * Transport interface, the whole protocol can be exercised with no sockets —
 * which keeps these tests fast and lets them run on any runtime.
 */
export class FakeTransport implements Transport {
  readonly id: string;
  readonly kind: TransportKind;
  readonly remote: RemoteInfo;
  readonly localPort = 6667;
  readonly lines: string[] = [];

  #closed = false;

  constructor(id: string, options: { secure?: boolean; kind?: TransportKind; ip?: string } = {}) {
    this.id = id;
    this.kind = options.kind ?? 'tcp';
    this.remote = {
      ip: options.ip ?? '127.0.0.1',
      port: 50000,
      secure: options.secure ?? false,
    };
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

export interface TestClient {
  transport: FakeTransport;
  /**
   * Feeds one raw line to the server, as if the client had sent it.
   *
   * Returns void for the synchronous majority of commands and a promise for
   * the asynchronous ones (AUTHENTICATE), matching `IrcServer.handleLine`.
   * `await client.send(...)` is always safe.
   */
  send(line: string): void | Promise<void>;
  /** Everything the server has sent, oldest first. */
  readonly lines: string[];
  /** Lines whose command matches, e.g. `of('001')` or `of('PRIVMSG')`. */
  of(command: string): string[];
  /** True if any received line contains `text`. */
  saw(text: string): boolean;
  /** Clears the buffer so an assertion can target what happens next. */
  reset(): void;
}

export interface Harness {
  server: IrcServer;
  connect(id: string, options?: { secure?: boolean; ip?: string }): TestClient;
  /** Connects and completes registration, returning a ready client. */
  register(nick: string, options?: { caps?: string[]; secure?: boolean; capVersion?: number }): TestClient;
  advance(ms: number): void;
}

export interface HarnessOptions {
  config?: Partial<Config>;
  sasl?: SaslProvider;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const config = configSchema.parse({
    server: { name: 'irc.test.org', numeric: 'AB', description: 'test server', network: 'TestNet' },
    listeners: [{ type: 'tcp', port: 6667 }],
    motd: { lines: ['Test MOTD'] },
    ...options.config,
  });

  // A controllable clock keeps timestamps deterministic and lets ping-timeout
  // behaviour be tested without waiting in real time.
  let clock = 1_700_000_000_000;

  const server = new IrcServer({
    config,
    now: () => clock,
    sasl: options.sasl,
    motd: config.motd.lines,
  });

  const connect = (id: string, connectOptions: { secure?: boolean; ip?: string } = {}): TestClient => {
    const transport = new FakeTransport(id, connectOptions);
    server.connect(transport);

    return {
      transport,
      lines: transport.lines,
      send: (line: string): void | Promise<void> => server.handleLine(transport, line),
      of: (command: string) =>
        transport.lines.filter((line) => parseMessage(line)?.command === command.toUpperCase()),
      saw: (text: string) => transport.lines.some((line) => line.includes(text)),
      reset: () => {
        transport.lines.length = 0;
      },
    };
  };

  return {
    server,
    connect,
    register(nick, registerOptions = {}) {
      const client = connect(nick, { secure: registerOptions.secure ?? false });

      if (registerOptions.caps) {
        client.send(`CAP LS ${registerOptions.capVersion ?? 302}`);
        client.send(`CAP REQ :${registerOptions.caps.join(' ')}`);
      }
      client.send(`NICK ${nick}`);
      client.send(`USER ${nick} 0 * :${nick} Tester`);
      if (registerOptions.caps) client.send('CAP END');

      return client;
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}

/** Extracts the parameters of the first line matching `command`. */
export function paramsOf(client: TestClient, command: string): string[] | undefined {
  for (const line of client.lines) {
    const msg = parseMessage(line);
    if (msg?.command === command.toUpperCase()) return msg.params;
  }
  return undefined;
}
