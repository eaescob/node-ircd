import { HANDSHAKE, parseP10, p10, ServerFlag, type P10Message } from './protocol.ts';
import type { LinkDirection, LinkTransport } from './transport.ts';

export type LinkStage = 'handshake' | 'bursting' | 'linked' | 'closed';

export interface LinkPeer {
  numeric: string;
  name: string;
  description: string;
  protocol: string;
  /** Letters from the peer's SERVER flags field. */
  flags: Set<string>;
}

/**
 * One server link.
 *
 * Holds the handshake state machine and burst bookkeeping. It knows nothing
 * about network state — `apply.ts` does that — so this stays small enough to
 * reason about, which matters because getting the handshake wrong desyncs a
 * whole network rather than breaking one client.
 */
export class LinkSession {
  readonly transport: LinkTransport;
  readonly direction: LinkDirection;
  /** Configured name of the peer, known up front for outbound links. */
  readonly expectedName: string | undefined;

  stage: LinkStage = 'handshake';
  peer: LinkPeer | undefined;

  /** Set once the peer sends EB — we have all of their state. */
  peerBursted = false;
  /** Set once we have sent our own EB. */
  selfBursted = false;
  /** Peer supplied the right password. */
  authenticated = false;
  /**
   * Password from the peer's PASS, held until SERVER names them — the secret
   * to compare against is per-link, so it cannot be checked until then.
   */
  receivedPassword: string | undefined;

  /** Server numerics reachable through this link, for routing and SQUIT. */
  readonly reachable = new Set<string>();

  lastActivity: number;
  /** When the link was accepted, used to bound how long a handshake may take. */
  readonly openedAt: number;

  /** A keepalive PING is outstanding and the peer has not spoken since. */
  awaitingPong = false;
  lastPingSent = 0;

  /**
   * Set once teardown has run. Separate from `stage`, because a transport that
   * errors and then closes fires teardown twice, and the second pass must not
   * announce a second netsplit.
   */
  detached = false;

  constructor(transport: LinkTransport, direction: LinkDirection, now: number, expectedName?: string) {
    this.transport = transport;
    this.direction = direction;
    this.expectedName = expectedName;
    this.lastActivity = now;
    this.openedAt = now;
  }

  /** Any inbound traffic proves the peer is alive, not just a PONG. */
  noteActivity(now: number): void {
    this.lastActivity = now;
    this.awaitingPong = false;
  }

  get numeric(): string | undefined {
    return this.peer?.numeric;
  }

  get name(): string {
    return this.peer?.name ?? this.expectedName ?? this.transport.description;
  }

  get isLinked(): boolean {
    return this.stage === 'linked';
  }

  /** Peer understands node-ircd's non-standard tokens (currently SETNAME). */
  get supportsExtensions(): boolean {
    return this.peer?.flags.has(ServerFlag.EXTENSIONS) ?? false;
  }

  /** Peer can parse IPv6 addresses in a NICK introduction. */
  get supportsIpv6(): boolean {
    return this.peer?.flags.has(ServerFlag.IPV6) ?? false;
  }

  /**
   * Peer is a services (U-lined) server, and so may send privileged tokens
   * such as SETHOST. Accepting those from an ordinary peer would let any
   * linked server rewrite any user's host.
   */
  get isServices(): boolean {
    return this.peer?.flags.has(ServerFlag.SERVICES) ?? false;
  }

  send(line: string): void {
    if (this.transport.closed) return;
    this.transport.send(line);
  }

  sendFrom(source: string | undefined, token: string, params: string[] = []): void {
    this.send(p10(source, token, params));
  }

  parse(line: string): P10Message | undefined {
    return parseP10(line, this.stage !== 'handshake');
  }

  /**
   * Sends ERROR and tears the link down.
   *
   * The stage is set to 'closed' *before* the ERROR goes out. With a
   * synchronous transport the peer's reply lands re-entrantly inside that
   * send, and if this session still looked open it would treat the reply as
   * another protocol violation and answer with a second ERROR — the two peers
   * then bounce errors off each other until the stack runs out.
   */
  fail(reason: string): void {
    if (this.stage === 'closed') return;
    this.stage = 'closed';

    if (!this.transport.closed) {
      this.transport.send(p10(undefined, HANDSHAKE.ERROR, [reason]));
    }
    this.transport.close(reason);
  }

  close(reason: string): void {
    if (this.stage === 'closed') return;
    this.stage = 'closed';
    this.transport.close(reason);
  }
}
