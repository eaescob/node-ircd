import { p10, s2sNeedsTime, toP10Time, Token, withTags } from './protocol.ts';
import type { LinkSession } from './session.ts';
import type { Channel } from '../state/channel.ts';
import type { User } from '../state/user.ts';
import type { ModeChange } from '../modes.ts';
import { formatModeChanges } from '../modes.ts';

/** The token of an already-built P10 line: the second field, or the first if sourceless. */
function tokenOf(line: string): string | undefined {
  const fields = line.split(' ', 2);
  const first = fields[0];
  if (first === undefined) return undefined;
  const looksLikeSource = first.length === 2 || first.length === 5;
  return looksLikeSource ? fields[1] : first;
}


/**
 * The set of active server links, plus the routing table and the propagation
 * API that command handlers call.
 *
 * Routing is a tree, as P10 assumes: every remote server is reachable through
 * exactly one link, and an event is forwarded to every link *except* the one it
 * arrived on. That is the whole loop-prevention story — there is no message id
 * or TTL, because a tree cannot loop.
 */
export class LinkHub {
  readonly #sessions = new Set<LinkSession>();
  /** Remote server numeric -> the link it is reachable through. */
  readonly #routes = new Map<string, LinkSession>();
  readonly #localNumeric: string;
  /** ISO-8601 timestamp for the `@time=` tag, injectable for deterministic tests. */
  readonly #now: () => string;

  constructor(localNumeric: string, now: () => number = Date.now) {
    this.#localNumeric = localNumeric;
    this.#now = () => new Date(now()).toISOString();
  }

  get size(): number {
    return this.#sessions.size;
  }

  sessions(): Iterable<LinkSession> {
    return this.#sessions;
  }

  add(session: LinkSession): void {
    this.#sessions.add(session);
  }

  remove(session: LinkSession): void {
    this.#sessions.delete(session);
    for (const [numeric, route] of this.#routes) {
      if (route === session) this.#routes.delete(numeric);
    }
  }

  /** Records that `numeric` is reachable through `session`. */
  route(numeric: string, session: LinkSession): void {
    this.#routes.set(numeric, session);
    session.reachable.add(numeric);
  }

  linkFor(numeric: string): LinkSession | undefined {
    return this.#routes.get(numeric);
  }

  /**
   * The single point every outbound link line passes through.
   *
   * It stamps `@time=` on client-visible messages, matching ircu2, and leaves
   * an already-tagged line alone — a relayed message keeps the timestamp of
   * where it was sent rather than acquiring a fresh one at each hop, which is
   * the entire point of federating the tag.
   */
  #emit(session: LinkSession, line: string): void {
    if (line.startsWith('@')) {
      session.send(line);
      return;
    }

    const token = tokenOf(line);
    if (token !== undefined && s2sNeedsTime(token)) {
      session.send(withTags(line, new Map([['time', this.#now()]])));
      return;
    }
    session.send(line);
  }

  /** Sends to every linked peer except `except`. */
  broadcast(line: string, except?: LinkSession | undefined): void {
    for (const session of this.#sessions) {
      if (session === except) continue;
      if (session.stage !== 'linked' && session.stage !== 'bursting') continue;
      this.#emit(session, line);
    }
  }

  /**
   * Sends only to peers matching `predicate`.
   *
   * Used for tokens outside standard P10: a real ircu2 peer would treat an
   * unknown token as a protocol error and drop the link, so extensions must
   * never be sent blindly.
   */
  broadcastWhere(
    line: string,
    predicate: (session: LinkSession) => boolean,
    except?: LinkSession | undefined,
  ): void {
    for (const session of this.#sessions) {
      if (session === except) continue;
      if (session.stage !== 'linked' && session.stage !== 'bursting') continue;
      if (!predicate(session)) continue;
      this.#emit(session, line);
    }
  }

  /** Sends toward one server, if we know how to reach it. */
  sendToServer(numeric: string, line: string): void {
    const session = this.#routes.get(numeric);
    if (session) this.#emit(session, line);
  }

  /**
   * Sends toward the server that owns `user`. Remote users only — a local user
   * needs no link at all.
   */
  sendToUser(user: User, line: string): void {
    if (user.isLocal) return;
    this.sendToServer(user.serverNumeric, line);
  }

  // ------------------------------------------------- propagation of local events

  userIntroduced(user: User, serverNumeric: string, ipEncoded: string): void {
    const params = [
      user.nick,
      '1',
      toP10Time(user.signonTime),
      user.username,
      user.host,
    ];

    const modes = [...user.modes].sort().join('');
    if (modes !== '') {
      params.push(`+${modes}`);
      // P10 puts the account name immediately after the mode string when +r is set.
      if (user.modes.has('r') && user.account !== undefined) params.push(user.account);
    }

    params.push(ipEncoded, user.numnick, user.realname);
    this.broadcast(p10(serverNumeric, Token.NICK, params));
  }

  /**
   * A KILL, addressed by numnick. `info` is P10's `path (reason)` form.
   *
   * Broadcast rather than routed: the target may be behind any link, and the
   * numnick makes it unambiguous which user is meant.
   */
  kill(numnick: string, info: string, except?: LinkSession | undefined): void {
    this.broadcast(p10(this.#localNumeric, Token.KILL, [numnick, info], true), except);
  }

  userQuit(user: User, reason: string, except?: LinkSession | undefined): void {
    this.broadcast(p10(user.numnick, Token.QUIT, [reason]), except);
  }

  nickChanged(user: User, newNick: string, at: number, except?: LinkSession | undefined): void {
    this.broadcast(p10(user.numnick, Token.NICK, [newNick, toP10Time(at)]), except);
  }

  /**
   * JOIN and CREATE are distinct in P10: CREATE carries the channel timestamp
   * and implies +o for the creator, JOIN is for a channel that already exists.
   * Sending JOIN for a new channel loses the timestamp that decides which side
   * wins on a burst collision.
   */
  userJoined(user: User, channel: Channel, created: boolean, except?: LinkSession | undefined): void {
    const token = created ? Token.CREATE : Token.JOIN;
    this.broadcast(p10(user.numnick, token, [channel.name, toP10Time(channel.createdAt)]), except);
  }

  userParted(user: User, channelName: string, reason: string, except?: LinkSession | undefined): void {
    const params = reason === '' ? [channelName] : [channelName, reason];
    this.broadcast(p10(user.numnick, Token.PART, params), except);
  }

  kicked(
    actor: User,
    channel: Channel,
    target: User,
    reason: string,
    except?: LinkSession | undefined,
  ): void {
    this.broadcast(
      p10(actor.numnick, Token.KICK, [channel.name, target.numnick, reason]),
      except,
    );
  }

  /**
   * `at` is passed explicitly rather than read back from `channel.topic`,
   * because clearing a topic leaves that undefined — and a timestamp of 0 would
   * be rejected by the receiving side's "ignore older topics" rule, making a
   * topic impossible to clear across a link.
   */
  topicChanged(
    actor: User,
    channel: Channel,
    text: string,
    at: number,
    except?: LinkSession | undefined,
  ): void {
    this.broadcast(
      p10(
        actor.numnick,
        Token.TOPIC,
        [channel.name, toP10Time(channel.createdAt), toP10Time(at), text],
        true,
      ),
      except,
    );
  }

  /**
   * Mode changes are relayed with prefix-mode parameters rewritten from nicks
   * to numnicks — a nick can change between here and the far end, a numnick
   * cannot.
   */
  channelModes(
    actor: User,
    channel: Channel,
    applied: readonly ModeChange[],
    resolveNumnick: (nick: string) => string | undefined,
    except?: LinkSession | undefined,
  ): void {
    if (applied.length === 0) return;

    const remapped = applied.map((change) => {
      if ((change.mode !== 'o' && change.mode !== 'v') || change.param === undefined) return change;
      const numnick = resolveNumnick(change.param);
      return numnick === undefined ? change : { ...change, param: numnick };
    });

    const { modes, params } = formatModeChanges(remapped);
    this.broadcast(p10(actor.numnick, Token.MODE, [channel.name, modes, ...params]), except);
  }

  userModes(user: User, modeString: string, except?: LinkSession | undefined): void {
    this.broadcast(p10(user.numnick, Token.MODE, [user.nick, modeString]), except);
  }

  /**
   * A changed ident@host, as user mode `+h user@host` — standard in the ircu
   * lineage, so this needs no extension negotiation.
   */
  chghost(user: User, except?: LinkSession | undefined): void {
    this.broadcast(
      p10(user.numnick, Token.MODE, [user.nick, '+h', `${user.username}@${user.host}`]),
      except,
    );
  }

  chghostCleared(user: User, except?: LinkSession | undefined): void {
    this.broadcast(p10(user.numnick, Token.MODE, [user.nick, '-h']), except);
  }

  /**
   * A realname change. P10 has no token for this, so it goes only to peers
   * that advertised the extension flag; everyone else simply keeps the old
   * realname until the user reconnects.
   */
  setname(user: User, except?: LinkSession | undefined): void {
    this.broadcastWhere(
      p10(user.numnick, Token.SETNAME, [user.realname], true),
      (session) => session.supportsExtensions,
      except,
    );
  }

  accountChanged(user: User, serverNumeric: string, except?: LinkSession | undefined): void {
    this.broadcast(
      p10(serverNumeric, Token.ACCOUNT, [user.numnick, user.account ?? '*']),
      except,
    );
  }

  awayChanged(user: User, awayMessage: string | undefined, except?: LinkSession | undefined): void {
    const params = awayMessage === undefined ? [] : [awayMessage];
    this.broadcast(p10(user.numnick, Token.AWAY, params), except);
  }

  /**
   * Channel messages go to every link except the origin. ircu2 narrows this to
   * links leading to servers that actually hold members; that optimization is
   * left out deliberately — it is a bandwidth win, not a correctness one, and
   * it needs a per-channel server set that would have to be kept correct
   * through every join, part, quit and netsplit.
   */
  channelMessage(
    sender: User,
    command: 'PRIVMSG' | 'NOTICE',
    target: string,
    text: string,
    clientTags?: ReadonlyMap<string, string> | undefined,
    except?: LinkSession | undefined,
  ): void {
    const token = command === 'PRIVMSG' ? Token.PRIVMSG : Token.NOTICE;
    // Client-only tags now cross links: they ride the same prefix as `time`,
    // so threading and reply tags survive a hop instead of being dropped.
    this.broadcast(this.#tagged(sender, token, [target, text], clientTags), except);
  }

  /**
   * TAGMSG to a channel. The tags ride in a parameter because P10 has no tag
   * section; only peers advertising the extension flag receive it.
   */
  tagmsg(
    sender: User,
    target: string,
    tags: ReadonlyMap<string, string> | undefined,
    except?: LinkSession | undefined,
  ): void {
    this.broadcast(this.#tagged(sender, Token.TAGMSG, [target], tags), except);
  }

  /** TAGMSG to a single remote user, routed rather than broadcast. */
  tagmsgToUser(sender: User, recipient: User, tags: ReadonlyMap<string, string> | undefined): void {
    if (recipient.isLocal) return;
    this.sendToServer(
      recipient.serverNumeric,
      this.#tagged(sender, Token.TAGMSG, [recipient.numnick], tags),
    );
  }

  /**
   * Builds a line whose tag prefix carries `time` plus any client-only tags.
   *
   * The time is stamped here rather than left to `#emit` so that it sits
   * before the client tags, which is the ordering the spec requires and which
   * stops a client from pushing server tags past the byte limit.
   */
  #tagged(
    sender: User,
    token: string,
    params: string[],
    clientTags: ReadonlyMap<string, string> | undefined,
  ): string {
    const tags = new Map<string, string>([['time', this.#now()]]);
    for (const [key, value] of clientTags ?? []) tags.set(key, value);
    return p10(sender.numnick, token, params, false, tags);
  }

  /** Direct messages are routed, not broadcast — only the target's server needs it. */
  userMessage(
    sender: User,
    command: 'PRIVMSG' | 'NOTICE',
    recipient: User,
    text: string,
    clientTags?: ReadonlyMap<string, string> | undefined,
  ): void {
    const token = command === 'PRIVMSG' ? Token.PRIVMSG : Token.NOTICE;
    this.sendToUser(recipient, this.#tagged(sender, token, [recipient.numnick, text], clientTags));
  }
}
