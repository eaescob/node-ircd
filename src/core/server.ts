import {
  clampMessageBytes,
  clientTagPolicy,
  message,
  parseMessage,
  serializeMessage,
  type ClientTagPolicy,
  type Message,
} from './message.ts';
import { Numeric } from './numerics.ts';
import { buildIsupportTokens, chunkIsupport } from './isupport.ts';
import { Network } from './state/network.ts';
import { User } from './state/user.ts';
import type { Channel } from './state/channel.ts';
import { Cap, type CapContext } from './caps/registry.ts';
import { dispatch } from './commands/index.ts';
import { LinkHub } from './link/hub.ts';
import { LinkManager } from './link/manager.ts';
// Populates the command registry; must come before any dispatch happens.
import './commands/all.ts';
import type { Transport } from './transport.ts';
import type { Config } from '../config/schema.ts';
import type { SaslProvider } from './sasl/provider.ts';

export const SERVER_VERSION = 'node-ircd-0.1.0';

/**
 * Tags that ride along with an outgoing message, applied per recipient
 * according to the capabilities that recipient negotiated. Building them once
 * and filtering at delivery time is what keeps `message-tags`, `msgid`,
 * `server-time` and `account-tag` from being sprinkled through every command.
 */
export interface OutgoingTags {
  msgid?: string | undefined;
  time?: string | undefined;
  account?: string | undefined;
  extra?: ReadonlyMap<string, string> | undefined;
}

export interface BroadcastOptions {
  skip?: User | undefined;
  /** Only deliver to users who negotiated this capability. */
  requireCap?: string | undefined;
  /** Only deliver to users who did *not* negotiate this capability. */
  excludeCap?: string | undefined;
  tags?: OutgoingTags | undefined;
}

export interface ServerOptions {
  config: Config;
  /** Injectable for deterministic tests. */
  now?: () => number;
  sasl?: SaslProvider | undefined;
  /** MOTD lines, already read from disk by the adapter (the core does no I/O). */
  motd?: readonly string[];
  /** Enables server-to-server links. Omit for a standalone server. */
  links?: boolean;
}

export class IrcServer {
  readonly config: Config;
  readonly network: Network;
  readonly startedAt: number;
  readonly sasl: SaslProvider | undefined;
  /** Which client-only tags may be relayed, from CLIENTTAGDENY. */
  readonly clientTags: ClientTagPolicy;
  /**
   * Server-to-server links. `undefined` on a standalone server, which is why
   * every propagation call site reads `server.hub?.…` — the cost of links when
   * there are none is one property check.
   */
  readonly hub: LinkHub | undefined;
  readonly links: LinkManager | undefined;

  readonly #now: () => number;
  readonly #motd: readonly string[];
  readonly #connections = new Map<string, User>();
  /** Tail of each connection's command chain, present only while one is in flight. */
  readonly #pending = new Map<string, Promise<void>>();
  readonly #disabledCaps: ReadonlySet<string>;
  readonly #isupport: string[];

  constructor(options: ServerOptions) {
    this.config = options.config;
    this.#now = options.now ?? (() => Date.now());
    this.sasl = options.sasl;
    this.#motd = options.motd ?? options.config.motd.lines;
    this.startedAt = this.#now();
    this.#disabledCaps = new Set(options.config.caps.disabled);

    this.network = new Network({
      numeric: options.config.server.numeric,
      name: options.config.server.name,
      description: options.config.server.description,
    });

    this.#isupport = buildIsupportTokens({
      network: options.config.server.network,
      limits: options.config.limits,
      clientTagDeny: options.config.caps.clientTagDeny,
    });

    this.clientTags = clientTagPolicy(options.config.caps.clientTagDeny);

    const linksEnabled = options.links ?? options.config.links.length > 0;
    this.hub = linksEnabled ? new LinkHub(options.config.server.numeric, this.#now) : undefined;
    this.links = linksEnabled ? new LinkManager(this) : undefined;
  }

  now(): number {
    return this.#now();
  }

  get serverName(): string {
    return this.config.server.name;
  }

  get isupportTokens(): readonly string[] {
    return this.#isupport;
  }

  /** Capability context for a given connection; STS and SASL depend on it. */
  capContext(user: User): CapContext {
    const sts = this.config.caps.sts;
    return {
      secure: user.transport?.remote.secure ?? false,
      saslEnabled: this.sasl !== undefined,
      saslMechanisms: this.sasl?.mechanisms ?? [],
      sts: sts?.enabled ? { port: sts.port, duration: sts.duration, preload: sts.preload } : undefined,
      disabled: this.#disabledCaps,
    };
  }

  // ---------------------------------------------------------------- lifecycle

  connect(transport: Transport): User {
    const now = this.#now();
    const user = new User({
      numnick: this.network.allocator.allocate(),
      serverNumeric: this.config.server.numeric,
      transport,
      ip: transport.remote.ip,
      host: transport.remote.ip,
      now,
    });

    this.#connections.set(transport.id, user);
    this.network.addUser(user);
    return user;
  }

  userFor(transport: Transport): User | undefined {
    return this.#connections.get(transport.id);
  }

  /**
   * Processes one line from a client.
   *
   * Commands from a single connection must take effect in the order they were
   * sent. Almost every handler is synchronous, so the common path runs inline
   * with no scheduling at all. The moment one returns a promise — SASL's
   * AUTHENTICATE is the only such handler today — subsequent lines from that
   * same connection are chained behind it, so a client that pipelines
   * `AUTHENTICATE ...` and `CAP END` in one segment cannot finish registration
   * before authentication resolves.
   *
   * The returned promise is for callers that need to await completion (tests);
   * adapters can ignore it.
   */
  handleLine(transport: Transport, line: string): void | Promise<void> {
    const pending = this.#pending.get(transport.id);

    if (pending) {
      const next = pending.then(() => this.#processLine(transport, line));
      this.#track(transport.id, next);
      return next;
    }

    let result: void | Promise<void>;
    try {
      result = this.#processLine(transport, line);
    } catch (cause) {
      console.error('[ircd] failed to process line:', cause);
      return;
    }

    if (result instanceof Promise) {
      this.#track(transport.id, result);
      return result;
    }
  }

  #processLine(transport: Transport, line: string): void | Promise<void> {
    const user = this.#connections.get(transport.id);
    if (!user) return;

    const msg = parseMessage(line);
    if (!msg) return;

    user.lastActivity = this.#now();
    user.awaitingPong = false;

    return dispatch(this, user, msg);
  }

  /** Records the tail of a connection's command chain, clearing it once idle. */
  #track(id: string, promise: Promise<void>): void {
    const settled = promise.catch(() => undefined);
    this.#pending.set(id, settled);
    void settled.then(() => {
      if (this.#pending.get(id) === settled) this.#pending.delete(id);
    });
  }

  /** Called by the adapter when the socket is gone; no ERROR can be sent. */
  disconnect(transport: Transport, reason = 'Connection closed'): void {
    const user = this.#connections.get(transport.id);
    if (!user) return;
    this.#connections.delete(transport.id);
    this.#pending.delete(transport.id);
    this.finishQuit(user, reason);
  }

  /**
   * Removes a user and tells everyone who shares a channel with them.
   * Safe to call for users that were never registered.
   *
   * `propagate` is false when the departure is already being announced another
   * way — a KILL, or a netsplit announced as one SQUIT rather than a QUIT per
   * casualty. Sending both would have peers process the same departure twice.
   */
  finishQuit(user: User, reason: string, propagate = true): void {
    if (!this.network.byNumnick.has(user.numnick)) return;

    if (user.isRegistered) {
      const quit = message('QUIT', [reason], { prefix: user.mask, forceTrailing: true });
      const tags = this.buildTags(user);
      for (const peer of this.network.commonAudience(user)) {
        this.deliver(peer, quit, tags);
      }
      // Only local departures are announced from here. A remote user's QUIT
      // already arrived over a link and is relayed by the link layer.
      if (propagate && user.isLocal) this.hub?.userQuit(user, reason);
    }

    this.network.removeUser(user, this.#now());
    if (user.transport) this.#connections.delete(user.transport.id);
  }

  /** Server-initiated close: sends ERROR, then tears the user down. */
  quit(user: User, reason: string, errorText = reason): void {
    if (user.transport && !user.transport.closed) {
      this.sendRaw(user, serializeMessage(message('ERROR', [`Closing Link: ${user.nick} (${errorText})`])));
      user.transport.close(errorText);
    }
    this.finishQuit(user, reason);
  }

  // ----------------------------------------------------------------- delivery

  sendRaw(user: User, line: string): void {
    const transport = user.transport;
    if (!transport || transport.closed) return;
    transport.send(clampMessageBytes(line));
  }

  /**
   * Delivers a message, attaching only the tags this recipient can understand.
   *
   * A client that never requested `message-tags` receives no tags at all, even
   * if it negotiated `account-tag`, because tags are only parseable by clients
   * that asked for the base capability.
   */
  deliver(user: User, msg: Message, tags?: OutgoingTags): void {
    if (!user.isLocal) return;

    if (tags) {
      const merged = new Map(msg.tags);
      const hasMessageTags = user.hasCap(Cap.MESSAGE_TAGS);

      // `server-time` and `account-tag` predate `message-tags` and are
      // negotiated independently — a client that asked for either has, by
      // definition, agreed to parse a tag prefix. Requiring `message-tags` as
      // well would silently withhold timestamps from a client that asked for
      // nothing else, which is the common case for a bouncer or logger.
      if (tags.time !== undefined && user.hasCap(Cap.SERVER_TIME)) merged.set('time', tags.time);
      if (tags.account !== undefined && user.hasCap(Cap.ACCOUNT_TAG)) merged.set('account', tags.account);

      // `msgid` is defined *inside* the message-tags spec, so it genuinely
      // depends on it, as do arbitrary client-only tags — carrying those is
      // the reason message-tags exists.
      if (tags.msgid !== undefined && hasMessageTags && user.hasCap(Cap.MSGID)) {
        merged.set('msgid', tags.msgid);
      }
      if (tags.extra && hasMessageTags) {
        for (const [key, value] of tags.extra) merged.set(key, value);
      }

      if (merged.size > 0) msg = { ...msg, tags: merged };
    }

    this.sendRaw(user, serializeMessage(msg));
  }

  sendNumeric(user: User, code: string, params: string[]): void {
    this.deliver(
      user,
      message(code, [user.nick === '*' ? '*' : user.nick, ...params], {
        prefix: this.serverName,
        forceTrailing: true,
      }),
    );
  }

  broadcastToChannel(channel: Channel, msg: Message, options: BroadcastOptions = {}): void {
    for (const member of channel.members.keys()) {
      if (member === options.skip) continue;
      if (!member.isLocal) continue;
      if (options.requireCap && !member.hasCap(options.requireCap)) continue;
      if (options.excludeCap && member.hasCap(options.excludeCap)) continue;
      this.deliver(member, msg, options.tags);
    }
  }

  /** Fans out to everyone sharing a channel with `user`, plus the user itself. */
  broadcastToCommon(user: User, msg: Message, options: BroadcastOptions = {}): void {
    const audience = this.network.commonAudience(user);
    if (options.skip !== user) audience.add(user);

    for (const peer of audience) {
      if (peer === options.skip) continue;
      if (!peer.isLocal) continue;
      if (options.requireCap && !peer.hasCap(options.requireCap)) continue;
      if (options.excludeCap && peer.hasCap(options.excludeCap)) continue;
      this.deliver(peer, msg, options.tags);
    }
  }

  /**
   * Builds the standard tag set for a message originating from `sender`.
   *
   * `time` may be overridden with a timestamp that arrived over a link, so a
   * relayed message shows when it was *sent* rather than when this server
   * happened to receive it — which is the whole reason ircu2 federates the tag.
   */
  buildTags(
    sender: User | undefined,
    options: { msgid?: boolean | undefined; time?: string | undefined } = {},
  ): OutgoingTags {
    return {
      // toISOString() is already the server-time format: 2024-01-01T00:00:00.000Z
      time: options.time ?? new Date(this.#now()).toISOString(),
      msgid: options.msgid === false ? undefined : crypto.randomUUID(),
      account: sender?.account,
    };
  }

  // ------------------------------------------------------------- registration

  completeRegistration(user: User): void {
    if (!user.canCompleteRegistration()) return;

    user.stage = 'registered';
    this.network.noteRegistered();
    // The network learns about a user at registration, not at connect: an
    // unregistered connection has no nick to introduce it by.
    this.links?.announceUser(user);

    const { server } = this.config;

    this.sendNumeric(user, Numeric.RPL_WELCOME, [
      `Welcome to the ${server.network} IRC Network, ${user.mask}`,
    ]);
    this.sendNumeric(user, Numeric.RPL_YOURHOST, [
      `Your host is ${server.name}, running version ${SERVER_VERSION}`,
    ]);
    this.sendNumeric(user, Numeric.RPL_CREATED, [
      `This server was created ${new Date(this.startedAt).toUTCString()}`,
    ]);
    this.sendNumeric(user, Numeric.RPL_MYINFO, [
      server.name,
      SERVER_VERSION,
      'iwsodgkrxO',
      'bklimnpstrDu',
      'bklov',
    ]);

    for (const chunk of chunkIsupport(this.#isupport)) {
      this.sendNumeric(user, Numeric.RPL_ISUPPORT, [...chunk, 'are supported by this server']);
    }

    this.sendLusers(user);
    this.sendMotd(user);

    if (user.modes.size > 0) {
      this.deliver(user, message('MODE', [user.nick, user.modeString()], { prefix: user.nick }));
    }
  }

  sendLusers(user: User): void {
    const network = this.network;
    const global = network.globalUserCount;
    const invisible = network.invisibleCount;
    const visible = Math.max(0, global - invisible);

    this.sendNumeric(user, Numeric.RPL_LUSERCLIENT, [
      `There are ${visible} users and ${invisible} invisible on ${network.servers.size} servers`,
    ]);
    if (network.operCount > 0) {
      this.sendNumeric(user, Numeric.RPL_LUSEROP, [String(network.operCount), 'operator(s) online']);
    }
    this.sendNumeric(user, Numeric.RPL_LUSERCHANNELS, [String(network.channels.size), 'channels formed']);
    this.sendNumeric(user, Numeric.RPL_LUSERME, [
      `I have ${network.localUserCount} clients and ${network.servers.size - 1} servers`,
    ]);
    this.sendNumeric(user, Numeric.RPL_LOCALUSERS, [
      String(network.localUserCount),
      String(network.maxLocalUsers),
      `Current local users ${network.localUserCount}, max ${network.maxLocalUsers}`,
    ]);
    this.sendNumeric(user, Numeric.RPL_GLOBALUSERS, [
      String(global),
      String(network.maxGlobalUsers),
      `Current global users ${global}, max ${network.maxGlobalUsers}`,
    ]);
  }

  sendMotd(user: User): void {
    if (this.#motd.length === 0) {
      this.sendNumeric(user, Numeric.ERR_NOMOTD, ['MOTD File is missing']);
      return;
    }
    this.sendNumeric(user, Numeric.RPL_MOTDSTART, [`- ${this.serverName} Message of the Day -`]);
    for (const line of this.#motd) this.sendNumeric(user, Numeric.RPL_MOTD, [`- ${line}`]);
    this.sendNumeric(user, Numeric.RPL_ENDOFMOTD, ['End of /MOTD command.']);
  }

  // ------------------------------------------------------------------- timers

  /**
   * Drives ping timeouts and registration timeouts. The adapter calls this on
   * an interval; the core owns the policy so every runtime behaves identically.
   */
  tick(): void {
    const now = this.#now();
    const { pingFrequency, pingTimeout, registrationTimeout } = this.config.limits;

    this.links?.tick();

    for (const user of [...this.#connections.values()]) {
      const idle = (now - user.lastActivity) / 1000;

      if (!user.isRegistered) {
        if ((now - user.signonTime) / 1000 > registrationTimeout) {
          this.quit(user, 'Registration timeout', 'Registration timeout');
        }
        continue;
      }

      if (user.awaitingPong && (now - user.lastPingSent) / 1000 > pingTimeout) {
        this.quit(user, `Ping timeout: ${Math.round((now - user.lastActivity) / 1000)} seconds`, 'Ping timeout');
        continue;
      }

      if (!user.awaitingPong && idle > pingFrequency) {
        user.awaitingPong = true;
        user.lastPingSent = now;
        this.sendRaw(user, serializeMessage(message('PING', [this.serverName], { prefix: this.serverName })));
      }
    }
  }

  get connectionCount(): number {
    return this.#connections.size;
  }
}
