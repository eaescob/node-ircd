/**
 * The I/O surface of a server link, mirroring the client-side `Transport`.
 *
 * A WebSocket carrying P10 is the primary implementation, but the interface is
 * deliberately transport-shaped rather than WebSocket-shaped: a plain TCP
 * socket speaking the same P10 to a real ircu2 server, or an HTTPS
 * POST/webhook pair for a peer that cannot hold a connection, both satisfy it
 * without the protocol layer noticing.
 */
export interface LinkTransport {
  readonly id: string;
  /** Human-readable, for logs: `ws://irc.peer.org/link` or `inbound 10.0.0.2`. */
  readonly description: string;
  /** Sends one P10 line. The transport handles framing. */
  send(line: string): void;
  close(reason?: string): void;
  readonly closed: boolean;
}

export type LinkDirection = 'inbound' | 'outbound';
