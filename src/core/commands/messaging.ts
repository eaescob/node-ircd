import { isChannelName } from '../casemap.ts';
import { clientOnlyTags, message } from '../message.ts';
import { Numeric } from '../numerics.ts';
import { PREFIX_CHARS, PREFIX_MODES } from '../modes.ts';
import { Cap } from '../caps/registry.ts';
import { register, splitTargets, type CommandContext } from './index.ts';
import type { Channel } from '../state/channel.ts';
import type { User } from '../state/user.ts';
import type { OutgoingTags } from '../server.ts';

type MessageKind = 'PRIVMSG' | 'NOTICE' | 'TAGMSG';

/**
 * PRIVMSG, NOTICE and TAGMSG.
 *
 * All three share target resolution and delivery; they differ in exactly three
 * ways, each of which matters:
 *
 * - NOTICE must never generate an automatic reply, so every error path is
 *   silent — otherwise two servers can bounce errors off each other forever.
 * - TAGMSG carries no text, and must only reach clients that negotiated
 *   `message-tags`; a client that never asked for tags would receive a message
 *   with no content and nothing to show for it.
 * - Only PRIVMSG triggers an away reply.
 */
function sendMessage(ctx: CommandContext, kind: MessageKind): void {
  const { server, user, params } = ctx;
  const isNotice = kind === 'NOTICE';
  const isTagOnly = kind === 'TAGMSG';
  const targets = params[0]!;
  const text = isTagOnly ? '' : params[1];

  if (targets === '') {
    if (!isNotice) server.sendNumeric(user, Numeric.ERR_NORECIPIENT, [`No recipient given (${kind})`]);
    return;
  }
  if (!isTagOnly && (text === undefined || text === '')) {
    server.sendNumeric(user, Numeric.ERR_NOTEXTTOSEND, ['No text to send']);
    return;
  }

  const list = splitTargets(targets, server.config.limits.maxtargets);
  if (list.length === 0) return;

  // One msgid per command, shared by every recipient, so a client that sees the
  // same message via two channels can deduplicate it. Client-only tags are
  // relayed verbatim, after the server's own tags.
  const tags: OutgoingTags = {
    ...server.buildTags(user),
    extra: clientOnlyTags(ctx.msg.tags, server.clientTags),
  };

  for (const target of list) {
    if (isChannelName(target) || isStatusPrefixed(target)) {
      deliverToChannel(ctx, kind, target, text ?? '', tags);
    } else {
      deliverToUser(ctx, kind, target, text ?? '', tags);
    }
  }
}

/** `@#chan` / `+#chan` address only the ops or voiced members of a channel. */
function isStatusPrefixed(target: string): boolean {
  return target.length > 1 && PREFIX_CHARS.includes(target[0]!) && isChannelName(target.slice(1));
}

function build(kind: MessageKind, target: string, text: string, prefix: string) {
  return kind === 'TAGMSG'
    ? message(kind, [target], { prefix })
    : message(kind, [target, text], { prefix, forceTrailing: true });
}

function deliverToChannel(
  ctx: CommandContext,
  kind: MessageKind,
  target: string,
  text: string,
  tags: OutgoingTags,
): void {
  const { server, user } = ctx;
  const isNotice = kind === 'NOTICE';

  const prefixIndex = PREFIX_CHARS.indexOf(target[0]!);
  const statusMode = prefixIndex === -1 ? undefined : PREFIX_MODES[prefixIndex];
  const name = statusMode === undefined ? target : target.slice(1);

  const channel = server.network.findChannel(name);
  if (!channel) {
    if (!isNotice) server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [name, 'No such channel']);
    return;
  }
  if (!channel.canSpeak(user)) {
    if (!isNotice) {
      server.sendNumeric(user, Numeric.ERR_CANNOTSENDTOCHAN, [channel.name, 'Cannot send to channel']);
    }
    return;
  }

  const out = build(kind, target, text, user.mask);

  for (const member of channel.members.keys()) {
    if (member === user || !member.isLocal) continue;
    // A status-prefixed message reaches only members holding that mode or higher.
    if (statusMode !== undefined && !hasStatusAtLeast(channel, member, statusMode)) continue;
    if (kind === 'TAGMSG' && !member.hasCap(Cap.MESSAGE_TAGS)) continue;
    server.deliver(member, out, tags);
  }

  // echo-message is not implemented, so the sender never receives its own copy.

  if (kind === 'TAGMSG') server.hub?.tagmsg(user, target, tags.extra);
  else server.hub?.channelMessage(user, kind, target, text, tags.extra);
}

/** True when `member` holds `mode` or any higher-ranked prefix mode. */
function hasStatusAtLeast(channel: Channel, member: User, mode: string): boolean {
  const rank = PREFIX_MODES.indexOf(mode);
  for (let i = 0; i <= rank; i++) {
    if (channel.hasMode(member, PREFIX_MODES[i]!)) return true;
  }
  return false;
}

function deliverToUser(
  ctx: CommandContext,
  kind: MessageKind,
  target: string,
  text: string,
  tags: OutgoingTags,
): void {
  const { server, user } = ctx;
  const isNotice = kind === 'NOTICE';

  const recipient = server.network.findUser(target);
  if (!recipient) {
    if (!isNotice) server.sendNumeric(user, Numeric.ERR_NOSUCHNICK, [target, 'No such nick']);
    return;
  }

  if (recipient.isLocal) {
    if (kind === 'TAGMSG' && !recipient.hasCap(Cap.MESSAGE_TAGS)) return;
    server.deliver(recipient, build(kind, recipient.nick, text, user.mask), tags);
  } else if (kind === 'TAGMSG') {
    server.hub?.tagmsgToUser(user, recipient, tags.extra);
  } else {
    server.hub?.userMessage(user, kind, recipient, text, tags.extra);
  }

  // Away replies are for PRIVMSG only: a NOTICE must not trigger one, and a
  // TAGMSG is not something a user reads.
  if (kind === 'PRIVMSG' && recipient.isAway) {
    server.sendNumeric(user, Numeric.RPL_AWAY, [recipient.nick, recipient.awayMessage!]);
  }
}

register(
  { name: 'PRIVMSG', minParams: 1, handler: (ctx) => sendMessage(ctx, 'PRIVMSG') },
  { name: 'NOTICE', minParams: 1, handler: (ctx) => sendMessage(ctx, 'NOTICE') },
  { name: 'TAGMSG', minParams: 1, handler: (ctx) => sendMessage(ctx, 'TAGMSG') },
);
