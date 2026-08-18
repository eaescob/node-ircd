import { fold } from '../casemap.ts';
import { clientOnlyTags, message } from '../message.ts';
import {
  DEFAULT_CHANNEL_MODE_SPEC,
  PREFIX_MODES,
  USER_MODES,
  USER_MODE_PARAM_ORDER,
  parseChannelModes,
  parseUserModes,
  type ModeChange,
} from '../modes.ts';
import { User } from '../state/user.ts';
import { Cap } from '../caps/registry.ts';
import { effectChannelModes, effectJoin, effectKick, effectPart, effectTopic } from '../effects.ts';
import { applyAccount, applyAway, applyChghost, applySetname, clearChghost } from '../events.ts';
import {
  decodeIp,
  fromP10Time,
  p10,
  parseBurstMembers,
  serializeP10,
  Token,
  type P10Message,
} from './protocol.ts';
import { serializeBurst } from './burst.ts';
import {
  extendKillPath,
  killLine,
  killPath,
  killUnknown,
  killUser,
  resolveNickCollision,
} from './collision.ts';
import type { IrcServer } from '../server.ts';
import type { LinkSession } from './session.ts';

/**
 * Applies one inbound P10 message.
 *
 * Two rules hold throughout:
 *
 * 1. State changes go through the same `effect*` helpers local commands use,
 *    so local clients see remote events exactly as they see local ones.
 * 2. Anything applied is then forwarded to every *other* link. The tree
 *    topology is what prevents loops; there is no message id or hop limit.
 */
export function applyRemote(server: IrcServer, session: LinkSession, msg: P10Message): void {
  const hub = server.hub;
  if (!hub) return;

  const relay = (line: string): void => hub.broadcast(line, session);

  switch (msg.token) {
    case Token.SERVER:
      return applyServer(server, session, msg);
    case Token.NICK:
      return applyNick(server, session, msg, relay);
    case Token.BURST:
      return applyBurst(server, session, msg, relay);
    case Token.END_OF_BURST:
      return applyEndOfBurst(server, session);
    case Token.END_OF_BURST_ACK:
      session.stage = 'linked';
      return;
    case Token.CREATE:
    case Token.JOIN:
      return applyJoin(server, session, msg, relay, msg.token === Token.CREATE);
    case Token.PART:
      return applyPart(server, session, msg, relay);
    case Token.QUIT:
      return applyQuit(server, session, msg, relay);
    case Token.MODE:
      return applyMode(server, session, msg, relay);
    case Token.KICK:
      return applyKick(server, session, msg, relay);
    case Token.TOPIC:
      return applyTopic(server, session, msg, relay);
    case Token.PRIVMSG:
    case Token.NOTICE:
      return applyMessage(server, session, msg, relay);
    case Token.KILL:
      return applyKillToken(server, session, msg, relay);
    case Token.TAGMSG:
      return applyTagmsgToken(server, session, msg);
    case Token.SETNAME:
      return applySetnameToken(server, session, msg);
    case Token.SETHOST:
      return applySethostToken(server, session, msg, relay);
    case Token.ACCOUNT:
      return applyAccountToken(server, msg, relay);
    case Token.AWAY:
      return applyAwayToken(server, msg, relay);
    case Token.SQUIT:
      return applySquit(server, session, msg, relay);
    case Token.PING:
      return applyPing(server, session, msg);
    case Token.PONG:
      // Liveness is already recorded by `noteActivity` for every inbound line.
      return;
    default:
      // Unknown tokens are ignored rather than fatal: a newer peer may send
      // things we do not implement, and dropping the link over it would be a
      // worse outcome than missing one event.
      return;
  }
}

// -------------------------------------------------------------------- SERVER

function applyServer(server: IrcServer, session: LinkSession, msg: P10Message): void {
  const [name, hops, , , , numericField, , description] = msg.params;
  if (!name || !numericField) return;

  // The field is `<numeric><max clients>`; only the leading 2 characters are
  // the server numeric.
  const numeric = numericField.slice(0, 2);
  if (server.network.servers.has(numeric)) return;

  server.network.servers.set(numeric, {
    numeric,
    name,
    description: description ?? name,
    uplink: msg.source ?? session.numeric,
    hopcount: Number.parseInt(hops ?? '1', 10) || 1,
    bursted: false,
  });

  server.hub?.route(numeric, session);
  // Announce the newly-learned server onward, so the rest of the tree can route to it.
  server.hub?.broadcast(
    p10(server.config.server.numeric, Token.SERVER, msg.params),
    session,
  );
}

// ---------------------------------------------------------------------- NICK

function applyNick(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  // A server source introduces a user; a client source is that client renaming.
  if (msg.source !== undefined && msg.source.length === 5) {
    const user = server.network.byNumnick.get(msg.source);
    const newNick = msg.params[0];
    if (!user || !newNick) return;

    const ts = fromP10Time(msg.params[1]) ?? server.now();

    const existing = server.network.findUser(newNick);
    if (existing && existing !== user) {
      const survivor = settleCollision(server, existing, {
        ts,
        username: user.username,
        host: user.host,
        numnick: user.numnick,
        user,
      });
      // The renaming user lost, so the rename never happens.
      if (!survivor) return;
    }

    user.nickTs = ts;
    const notice = message('NICK', [newNick], { prefix: user.mask });
    server.network.bindNick(user, newNick);
    server.broadcastToCommon(user, notice, { tags: server.buildTags(user) });
    relay(serializeP10(msg));
    return;
  }

  const introduced = parseUserIntro(server, msg);
  if (!introduced) return;

  const existing = server.network.findUser(introduced.nick);
  if (existing) {
    const survivor = settleCollision(server, existing, {
      ts: introduced.nickTs,
      username: introduced.username,
      host: introduced.host,
      numnick: introduced.numnick,
      user: undefined,
    });
    // The incoming user lost: it is never added, and the N is not relayed —
    // downstream servers must not learn about a user that has been killed.
    if (!survivor) return;
  }

  server.network.addUser(introduced);
  server.network.noteRegistered();
  relay(serializeP10(msg));
}

interface IncomingParty {
  ts: number;
  username: string;
  host: string;
  numnick: string;
  /** Present when the incoming side is a user we already know (a rename). */
  user: User | undefined;
}

/**
 * Applies the P10 collision rules and issues the resulting kills.
 *
 * Returns true when the incoming user survives and the caller should proceed,
 * false when it lost and the caller must abandon the change.
 */
function settleCollision(server: IrcServer, existing: User, incoming: IncomingParty): boolean {
  const outcome = resolveNickCollision(
    { ts: existing.nickTs, username: existing.username, host: existing.host },
    { ts: incoming.ts, username: incoming.username, host: incoming.host },
  );

  const info = killPath(server, 'Nick collision');

  if (outcome === 'kill-existing' || outcome === 'kill-both') {
    killUser(server, existing, info);
  }

  if (outcome === 'kill-incoming' || outcome === 'kill-both') {
    // A renaming user is already in our state and must be removed properly; an
    // introduction we rejected was never added, so only the network is told.
    if (incoming.user) killUser(server, incoming.user, info);
    else killUnknown(server, incoming.numnick, info);
    return false;
  }

  return true;
}

/**
 * `<source> D <target numnick> :<path (reason)>`
 *
 * Relayed onward with our peer's name prepended to the path, per P10, and
 * relayed even when the target is unknown here — it may live further along the
 * tree.
 */
function applyKillToken(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const numnick = msg.params[0];
  if (!numnick) return;

  const info = extendKillPath(session, msg.params[1] ?? 'Killed');
  const target = server.network.byNumnick.get(numnick);

  if (target) {
    const reason = `Killed (${info})`;
    if (target.isLocal && target.transport && !target.transport.closed) {
      server.sendRaw(target, `ERROR :Closing Link: ${target.nick} (${reason})`);
      target.transport.close(reason);
    }
    // propagate=false: the KILL we relay below already announces the departure.
    server.finishQuit(target, reason, false);
  }

  relay(killLine(msg.source ?? server.config.server.numeric, numnick, info));
}

/**
 * `<server> N <nick> <hops> <ts> <user> <host> [+modes [account]] <ip> <numnick> :<realname>`
 *
 * The optional mode field is what makes this fiddly: the parameters after it
 * shift, and the account name is only present when the modes contain `r`. So
 * the tail is located from the end (ip, numnick, realname are always the last
 * three) rather than counted from the front.
 */
function parseUserIntro(server: IrcServer, msg: P10Message): User | undefined {
  const params = msg.params;
  if (params.length < 8) return undefined;

  const nick = params[0]!;
  const signon = fromP10Time(params[2]) ?? server.now();
  const username = params[3]!;
  const host = params[4]!;

  const realname = params[params.length - 1]!;
  const numnick = params[params.length - 2]!;
  const ip = decodeIp(params[params.length - 3]!);

  // Anything between the host and the trailing three is the mode block.
  const modeBlock = params.slice(5, params.length - 3);
  const modes = new Set<string>();
  let account: string | undefined;
  let cloak: string | undefined;

  if (modeBlock.length > 0 && modeBlock[0]!.startsWith('+')) {
    for (const mode of modeBlock[0]!) {
      if (mode !== '+' && USER_MODES.includes(mode)) modes.add(mode);
    }

    // Parameters are consumed in P10's mandated order, not in the order the
    // letters appear. Reading them positionally is how implementations end up
    // treating a `+h` cloak as an account name.
    let index = 1;
    for (const mode of USER_MODE_PARAM_ORDER) {
      if (!modes.has(mode)) continue;
      const value = modeBlock[index];
      if (value === undefined) break;
      index++;
      if (mode === 'r') account = value;
      else if (mode === 'h') cloak = value;
    }
  }

  if (server.network.byNumnick.has(numnick)) return undefined;

  const user = new User({
    numnick,
    serverNumeric: msg.source ?? numnick.slice(0, 2),
    ip,
    host,
    now: signon,
  });

  user.nick = nick;
  user.nickTs = signon;
  user.username = username;
  user.realUsername = username;
  user.realname = realname;
  user.modes = modes;
  user.account = account;
  user.stage = 'registered';

  // With +h, the visible ident@host is the cloak; the fields before it already
  // carry the cloaked values, so this only matters when the two disagree.
  if (cloak !== undefined) {
    const at = cloak.lastIndexOf('@');
    if (at > 0) {
      user.username = cloak.slice(0, at);
      user.host = cloak.slice(at + 1);
    }
  }

  return user;
}

// --------------------------------------------------------------------- BURST

/**
 * `<server> B <channel> <ts> [+modes [params]] <members> [:%<bans>]`
 *
 * Timestamp resolution: the lower channel timestamp wins. When the peer's
 * channel is older, their modes replace ours; when ours is older, we keep ours
 * and their modes are dropped. Members are always merged in either direction —
 * losing a mode war must not lose the users.
 */
function applyBurst(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const name = msg.params[0];
  const timestamp = fromP10Time(msg.params[1]);
  if (!name || timestamp === undefined) return;

  const rest = msg.params.slice(2);
  let index = 0;

  const modeStrings: string[] = [];
  if (rest[index]?.startsWith('+')) {
    const modeSpec = rest[index]!;
    modeStrings.push(modeSpec);
    index++;
    // +k and +l carry parameters; count how many follow.
    for (const mode of modeSpec) {
      if (mode === 'k' || mode === 'l') {
        const param = rest[index];
        if (param !== undefined) {
          modeStrings.push(param);
          index++;
        }
      }
    }
  }

  let memberList = '';
  let banList: string | undefined;

  for (; index < rest.length; index++) {
    const part = rest[index]!;
    if (part.startsWith('%')) banList = part.slice(1);
    else memberList = part;
  }

  const existing = server.network.findChannel(name);
  const { channel } = server.network.ensureChannel(name, timestamp);

  const theirsIsOlder = timestamp < channel.createdAt;
  const oursIsOlder = existing !== undefined && channel.createdAt < timestamp;

  if (theirsIsOlder) {
    // Their channel predates ours, so it wins wholesale: adopt their creation
    // time and discard everything we accumulated on what turns out to be a
    // younger incarnation — modes, ops, bans, invites and the topic.
    //
    // Clearing the topic matters and is easy to miss: the topic then arrives
    // in their burst's TOPIC line, whose timestamp would otherwise lose to
    // ours and be ignored, leaving the two servers permanently disagreeing.
    channel.createdAt = timestamp;
    channel.modes.clear();
    channel.key = undefined;
    channel.limit = undefined;
    channel.topic = undefined;
    channel.invited.clear();
    channel.bans.length = 0;
    for (const membership of channel.members.values()) membership.modes.clear();
  }

  if (!oursIsOlder && modeStrings.length > 0) {
    const parsed = parseChannelModes(modeStrings[0]!, modeStrings.slice(1), DEFAULT_CHANNEL_MODE_SPEC);
    for (const change of parsed.changes) {
      if (!change.adding) continue;
      if (change.mode === 'k') channel.key = change.param;
      else if (change.mode === 'l') channel.limit = Number.parseInt(change.param ?? '', 10) || undefined;
      else channel.modes.add(change.mode);
    }
  }

  for (const member of parseBurstMembers(memberList)) {
    const user = server.network.byNumnick.get(member.numnick);
    if (!user) continue;
    if (channel.has(user)) continue;
    // Prefix modes from the losing side of a timestamp war are discarded.
    effectJoin(server, user, channel, oursIsOlder ? [] : member.modes.split(''));
  }

  if (banList !== undefined) {
    for (const mask of banList.split(' ')) {
      if (mask !== '') channel.addBan(mask, session.name, timestamp);
    }
  }

  relay(serializeP10(msg));
}

function applyEndOfBurst(server: IrcServer, session: LinkSession): void {
  session.peerBursted = true;
  if (session.numeric) {
    const remote = server.network.servers.get(session.numeric);
    if (remote) remote.bursted = true;
  }

  session.sendFrom(server.config.server.numeric, Token.END_OF_BURST_ACK, []);

  // Our own burst is sent as soon as the handshake completes, so by the time
  // the peer's EB arrives we are normally done. The guard covers a peer that
  // bursts faster than we do.
  if (!session.selfBursted) sendBurst(server, session);
  if (session.selfBursted) session.stage = 'linked';
}

/** Sends this server's full state followed by EB. */
export function sendBurst(server: IrcServer, session: LinkSession): void {
  if (session.selfBursted) return;
  session.selfBursted = true;
  for (const line of serializeBurst(server, session)) session.send(line);
}

// ------------------------------------------------------------ channel events

function applyJoin(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
  created: boolean,
): void {
  const user = resolveClient(server, msg.source);
  const name = msg.params[0];
  if (!user || !name) return;

  const timestamp = fromP10Time(msg.params[1]) ?? server.now();
  const { channel } = server.network.ensureChannel(name, timestamp);
  if (channel.has(user)) return;

  effectJoin(server, user, channel, created ? ['o'] : []);
  relay(serializeP10(msg));
  void session;
}

function applyPart(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const user = resolveClient(server, msg.source);
  if (!user || !msg.params[0]) return;

  const reason = msg.params[1] ?? '';
  for (const name of msg.params[0].split(',')) {
    const channel = server.network.findChannel(name);
    if (channel?.has(user)) effectPart(server, user, channel, reason);
  }

  relay(serializeP10(msg));
  void session;
}

function applyQuit(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const user = resolveClient(server, msg.source);
  if (!user) return;

  server.finishQuit(user, msg.params[0] ?? 'Quit');
  relay(serializeP10(msg));
  void session;
}

function applyKick(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const actor = resolveClient(server, msg.source);
  const channel = msg.params[0] ? server.network.findChannel(msg.params[0]) : undefined;
  const target = msg.params[1] ? server.network.byNumnick.get(msg.params[1]) : undefined;
  if (!channel || !target || !channel.has(target)) return;

  const actorMask = actor?.mask ?? server.network.serverName(msg.source?.slice(0, 2) ?? '');
  effectKick(server, actorMask, channel, target, msg.params[2] ?? target.nick);

  relay(serializeP10(msg));
  void session;
}

function applyTopic(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const actor = resolveClient(server, msg.source);
  const channel = msg.params[0] ? server.network.findChannel(msg.params[0]) : undefined;
  if (!channel) return;

  // P10 counts TOPIC's optional parameters from the *end*:
  //   -1 <topic>  -2 [<topic changed time>]  -3 [<channel creation time>]
  // Counting from the front breaks the moment a timestamp is omitted.
  const count = msg.params.length;
  const text = msg.params[count - 1] ?? '';
  const topicTime = count >= 3 ? fromP10Time(msg.params[count - 2]) : undefined;
  const channelTime = count >= 4 ? fromP10Time(msg.params[count - 3]) : undefined;

  // Two rules from the P10 spec, both of which exist to stop a burst from
  // overwriting newer state with older state. Without them, whichever side
  // happens to burst last wins and two servers can disagree about the topic
  // indefinitely.
  if (topicTime !== undefined && channel.topic && topicTime < channel.topic.setAt) return;
  if (channelTime !== undefined && channelTime > channel.createdAt) return;

  // P10 has no field for *who* set a topic, so a topic learned from a server
  // is attributed to that server. Inventing a parameter here would break
  // interop with ircu2 and Nefarious for a cosmetic gain in RPL_TOPICWHOTIME.
  const actorMask = actor?.mask ?? server.network.serverName(msg.source?.slice(0, 2) ?? '');
  effectTopic(server, actorMask, channel, text, topicTime ?? server.now());

  relay(serializeP10(msg));
  void session;
}

function applyMode(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const target = msg.params[0];
  const modeString = msg.params[1];
  if (!target || !modeString) return;

  const actor = resolveClient(server, msg.source);

  const channel = server.network.findChannel(target);
  if (!channel) {
    // A user mode change on a remote user; apply it so WHOIS and +r stay right.
    const user = actor ?? server.network.findUser(target);
    if (user) {
      for (const change of parseUserModes(modeString, msg.params.slice(2)).changes) {
        // `+h user@host` is the ircu-lineage chghost. Routing it through the
        // same helper local changes use means remote cloaks reach clients that
        // negotiated the chghost capability, not just the state tables.
        if (change.mode === 'h') {
          if (change.adding && change.param) {
            const at = change.param.lastIndexOf('@');
            if (at > 0) {
              applyChghost(server, user, change.param.slice(0, at), change.param.slice(at + 1), false);
            }
          } else if (!change.adding) {
            clearChghost(server, user, false);
          }
          continue;
        }

        if (change.adding) user.modes.add(change.mode);
        else user.modes.delete(change.mode);
      }
    }
    relay(serializeP10(msg));
    return;
  }

  const parsed = parseChannelModes(
    modeString,
    msg.params.slice(2),
    DEFAULT_CHANNEL_MODE_SPEC,
    Number.POSITIVE_INFINITY,
  );

  const applied: ModeChange[] = [];

  for (const change of parsed.changes) {
    if (PREFIX_MODES.includes(change.mode)) {
      // Prefix parameters arrive as numnicks on a link, not nicks.
      const member = change.param ? server.network.byNumnick.get(change.param) : undefined;
      const membership = member ? channel.members.get(member) : undefined;
      if (!membership || !member) continue;
      if (change.adding) membership.modes.add(change.mode);
      else membership.modes.delete(change.mode);
      applied.push({ ...change, param: member.nick });
      continue;
    }

    switch (change.mode) {
      case 'k':
        channel.key = change.adding ? change.param : undefined;
        applied.push(change);
        break;
      case 'l':
        channel.limit = change.adding ? Number.parseInt(change.param ?? '', 10) || undefined : undefined;
        applied.push(change);
        break;
      case 'b': {
        if (!change.param) break;
        const changed = change.adding
          ? channel.addBan(change.param, actor?.mask ?? session.name, server.now())
          : channel.removeBan(change.param);
        if (changed) applied.push(change);
        break;
      }
      default:
        if (change.adding) channel.modes.add(change.mode);
        else channel.modes.delete(change.mode);
        applied.push(change);
    }
  }

  const actorMask = actor?.mask ?? server.network.serverName(msg.source?.slice(0, 2) ?? '');
  effectChannelModes(server, actorMask, channel, applied);

  relay(serializeP10(msg));
}

// -------------------------------------------------------------------- messages

function applyMessage(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const sender = resolveClient(server, msg.source);
  const target = msg.params[0];
  const text = msg.params[1];
  if (!sender || !target || text === undefined) return;

  const command = msg.token === Token.PRIVMSG ? 'PRIVMSG' : 'NOTICE';
  // Client-only tags cross links now, so a relayed message keeps its threading
  // and reply tags along with the origin's timestamp.
  const tags = {
    ...server.buildTags(sender, { time: msg.tags.get('time') }),
    extra: clientOnlyTags(msg.tags, server.clientTags),
  };

  // A numnick target is a direct message to one user.
  if (target.length === 5 && server.network.byNumnick.has(target)) {
    const recipient = server.network.byNumnick.get(target)!;
    if (recipient.isLocal) {
      server.deliver(
        recipient,
        message(command, [recipient.nick, text], { prefix: sender.mask, forceTrailing: true }),
        tags,
      );
    } else {
      // Not ours — keep routing it toward the server that owns it.
      server.hub?.sendToUser(recipient, p10(msg.source, msg.token, msg.params));
    }
    return;
  }

  const channel = server.network.findChannel(target.replace(/^[@+]/, ''));
  if (channel) {
    server.broadcastToChannel(
      channel,
      message(command, [target, text], { prefix: sender.mask, forceTrailing: true }),
      { skip: sender, tags },
    );
    relay(serializeP10(msg));
    return;
  }

  void session;
}

/**
 * `<numnick> TM <target> :<tag string>`
 *
 * Delivered only to local clients holding `message-tags`, then relayed to other
 * extension-capable peers. The tags arrive as an ordinary parameter because P10
 * has no tag section of its own.
 */
function applyTagmsgToken(server: IrcServer, session: LinkSession, msg: P10Message): void {
  const sender = resolveClient(server, msg.source);
  const target = msg.params[0];
  if (!sender || !target) return;

  // Tags ride the line's prefix, matching ircu2, so there is no parameter to
  // decode here — and the origin's `@time=` is preserved rather than restamped.
  const clientTags = clientOnlyTags(msg.tags, server.clientTags);
  const tags = { ...server.buildTags(sender, { time: msg.tags.get('time') }), extra: clientTags };

  if (target.length === 5 && server.network.byNumnick.has(target)) {
    const recipient = server.network.byNumnick.get(target)!;
    if (recipient.isLocal) {
      if (recipient.hasCap(Cap.MESSAGE_TAGS)) {
        server.deliver(recipient, message('TAGMSG', [recipient.nick], { prefix: sender.mask }), tags);
      }
    } else {
      server.hub?.tagmsgToUser(sender, recipient, clientTags);
    }
    return;
  }

  const channel = server.network.findChannel(target.replace(/^[@+]/, ''));
  if (!channel) return;

  const out = message('TAGMSG', [target], { prefix: sender.mask });
  for (const member of channel.members.keys()) {
    if (member === sender || !member.isLocal) continue;
    if (!member.hasCap(Cap.MESSAGE_TAGS)) continue;
    server.deliver(member, out, tags);
  }

  // Relayed onward to every other extension-capable peer, never back to the
  // link it arrived on.
  server.hub?.tagmsg(sender, target, clientTags, session);
}

// ------------------------------------------------------------- ping and pong

/**
 * `<source> G <source token> [<target server name>]`
 *
 * With a target server name the ping is forwarded toward that server; without
 * one — or once it has arrived — it is answered with a PONG whose second
 * parameter echoes the ping's first, so the originator can match the reply.
 */
function applyPing(server: IrcServer, session: LinkSession, msg: P10Message): void {
  const token = msg.params[0] ?? server.config.server.numeric;
  const targetName = msg.params[1];

  if (targetName !== undefined && fold(targetName) !== fold(server.serverName)) {
    const target = [...server.network.servers.values()].find(
      (remote) => fold(remote.name) === fold(targetName),
    );
    if (target && target.numeric !== server.config.server.numeric) {
      server.hub?.sendToServer(target.numeric, p10(msg.source, Token.PING, msg.params));
      return;
    }
    // Unknown target: answering ourselves is better than dropping it silently.
  }

  session.sendFrom(server.config.server.numeric, Token.PONG, [
    server.config.server.numeric,
    token,
  ]);
}

// ------------------------------------------------------- setname and sethost

/**
 * `<numnick> RN :<realname>` — a node-ircd extension, not standard P10.
 *
 * Only relayed onward to peers that advertised the extension flag, so it never
 * reaches an ircu2 server that would treat it as a protocol error.
 */
function applySetnameToken(server: IrcServer, session: LinkSession, msg: P10Message): void {
  const user = resolveClient(server, msg.source);
  const realname = msg.params[0];
  if (!user || realname === undefined) return;

  applySetname(server, user, realname, false);
  server.hub?.setname(user, session);
}

/**
 * `<source> SH <target numnick> <new ident> <new host>`
 *
 * A services server asking us to change one of *our* users' host. This is the
 * P10-native route for a channel service to assign a cloak. It is refused from
 * an ordinary peer — otherwise any linked server could rewrite any user's host.
 *
 * The change is applied on the target's own server, which then announces the
 * result as `+h user@host`; that announcement is what the rest of the network
 * (and local chghost-capable clients) actually see.
 */
function applySethostToken(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const target = msg.params[0] ? server.network.byNumnick.get(msg.params[0]) : undefined;
  const ident = msg.params[1];
  const host = msg.params[2];
  if (!target || !ident || !host) return;

  if (!session.isServices) {
    console.warn(`[link ${session.name}] refused SETHOST from a non-services peer`);
    return;
  }

  if (!target.isLocal) {
    // Not ours: keep routing it toward the server that owns the user.
    server.hub?.sendToUser(target, p10(msg.source, Token.SETHOST, msg.params));
    return;
  }

  // applyChghost propagates the resulting +h to every link, so the SETHOST
  // itself is not relayed further.
  applyChghost(server, target, ident, host);
  void relay;
}

// ---------------------------------------------------------- account and away

function applyAccountToken(server: IrcServer, msg: P10Message, relay: (line: string) => void): void {
  const user = msg.params[0] ? server.network.byNumnick.get(msg.params[0]) : undefined;
  if (!user) return;

  const account = msg.params[1];
  applyAccount(server, user, account === '*' ? undefined : account);
  relay(serializeP10(msg));
}

function applyAwayToken(server: IrcServer, msg: P10Message, relay: (line: string) => void): void {
  const user = resolveClient(server, msg.source);
  if (!user) return;

  applyAway(server, user, msg.params[0]);
  relay(serializeP10(msg));
}

// -------------------------------------------------------------------- SQUIT

function applySquit(
  server: IrcServer,
  session: LinkSession,
  msg: P10Message,
  relay: (line: string) => void,
): void {
  const name = msg.params[0];
  if (!name) return;

  const target = [...server.network.servers.values()].find(
    (remote) => fold(remote.name) === fold(name),
  );
  if (!target) return;

  splitServer(server, target.numeric, msg.params[2] ?? 'Netsplit');
  relay(serializeP10(msg));
  void session;
}

/**
 * Removes a server and everything behind it.
 *
 * Called both on an explicit SQUIT and when a link drops — from this server's
 * point of view those are the same event, and users behind a dead link must
 * QUIT locally or they linger as ghosts forever.
 */
export function splitServer(server: IrcServer, numeric: string, reason: string): void {
  const doomed = new Set<string>([numeric]);

  // Collect the whole subtree: any server whose uplink is already doomed.
  let grew = true;
  while (grew) {
    grew = false;
    for (const remote of server.network.servers.values()) {
      if (remote.uplink !== undefined && doomed.has(remote.uplink) && !doomed.has(remote.numeric)) {
        doomed.add(remote.numeric);
        grew = true;
      }
    }
  }

  for (const user of [...server.network.byNumnick.values()]) {
    if (doomed.has(user.serverNumeric)) server.finishQuit(user, reason);
  }
  for (const dead of doomed) server.network.servers.delete(dead);
}

function resolveClient(server: IrcServer, source: string | undefined): User | undefined {
  if (source === undefined || source.length !== 5) return undefined;
  return server.network.byNumnick.get(source);
}
