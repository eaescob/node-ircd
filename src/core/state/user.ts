import type { Transport } from '../transport.ts';
import type { Channel } from './channel.ts';

export type RegistrationStage = 'pending' | 'registered';

/**
 * A user anywhere on the network. Local users carry a `transport`; users
 * learned from a server link do not. Keeping one class for both means channel
 * membership, mode handling and WHO/WHOIS need no local/remote branching —
 * only message delivery does.
 */
export class User {
  /** P10 numnick — stable for the lifetime of the connection, unlike the nick. */
  readonly numnick: string;
  readonly transport: Transport | undefined;
  readonly signonTime: number;

  /**
   * When this user last changed nick, counting connection as a change.
   *
   * This is the timestamp P10 carries in NICK and the one nick-collision
   * resolution compares — not `signonTime`. Per spec it does *not* advance for
   * a case-only change (`bob` -> `Bob`), because that would let a user win a
   * collision they should lose simply by re-casing their nick.
   */
  nickTs: number;

  nick = '*';
  username = '';
  realname = '';
  /** Hostname as shown to other users; may be cloaked or set via CHGHOST. */
  host = '';
  /** True hostname/IP before cloaking, used for oper views and ban matching. */
  readonly realHost: string;
  /**
   * Ident as it was at registration. `+h` replaces `username`/`host` with a
   * service-assigned pair; `-h` restores both from here, which is why the
   * original ident has to be kept alongside the original host.
   */
  realUsername = '';
  readonly ip: string;

  /** Numnick of the server this user is on. */
  serverNumeric: string;

  account: string | undefined;
  accountId: number | undefined;
  awayMessage: string | undefined;
  modes = new Set<string>();

  readonly channels = new Set<Channel>();
  /** Channels this user holds an outstanding invite to. */
  readonly invites = new Set<string>();

  readonly caps = new Set<string>();
  /** Set once CAP LS/REQ negotiation is in progress; registration waits for CAP END. */
  capNegotiating = false;
  /** CAP protocol version the client asked for (302 enables values and cap-notify). */
  capVersion = 301;

  stage: RegistrationStage = 'pending';
  /** Set by PASS; ircu2 uses it for connection classes, we keep it for links. */
  password: string | undefined;

  lastActivity: number;
  lastPingSent = 0;
  awaitingPong = false;

  /** In-progress SASL exchange, if any. */
  sasl: { mechanism: string; buffer: string } | undefined;

  constructor(init: {
    numnick: string;
    serverNumeric: string;
    transport?: Transport | undefined;
    ip: string;
    host: string;
    now: number;
  }) {
    this.numnick = init.numnick;
    this.serverNumeric = init.serverNumeric;
    this.transport = init.transport;
    this.ip = init.ip;
    this.host = init.host;
    this.realHost = init.host;
    this.signonTime = init.now;
    this.nickTs = init.now;
    this.lastActivity = init.now;
  }

  get isLocal(): boolean {
    return this.transport !== undefined;
  }

  get isRegistered(): boolean {
    return this.stage === 'registered';
  }

  get isAway(): boolean {
    return this.awayMessage !== undefined;
  }

  get isInvisible(): boolean {
    return this.modes.has('i');
  }

  get isOper(): boolean {
    return this.modes.has('o') || this.modes.has('O');
  }

  /** `nick!user@host`, the prefix used as the source of this user's messages. */
  get mask(): string {
    return `${this.nick}!${this.username}@${this.host}`;
  }

  hasCap(name: string): boolean {
    return this.caps.has(name);
  }

  /** True once both NICK and USER have been seen and CAP negotiation has ended. */
  canCompleteRegistration(): boolean {
    return this.stage === 'pending' && this.nick !== '*' && this.username !== '' && !this.capNegotiating;
  }

  modeString(): string {
    const modes = [...this.modes].sort().join('');
    return modes === '' ? '' : `+${modes}`;
  }
}
