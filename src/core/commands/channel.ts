import { fold, isValidChannel } from '../casemap.ts';
import { message } from '../message.ts';
import { Numeric } from '../numerics.ts';
import { Cap } from '../caps/registry.ts';
import { effectJoin, effectKick, effectPart, effectTopic } from '../effects.ts';
import { register, splitTargets, type CommandContext } from './index.ts';
import type { Channel } from '../state/channel.ts';
import type { User } from '../state/user.ts';
import type { IrcServer } from '../server.ts';

// ------------------------------------------------------------------- JOIN

function handleJoin(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const targetList = params[0]!;

  // `JOIN 0` is the documented way to leave every channel at once.
  if (targetList === '0') {
    for (const channel of [...user.channels]) partChannel(server, user, channel, 'Left all channels');
    return;
  }

  const names = splitTargets(targetList, server.config.limits.maxtargets);
  const keys = (params[1] ?? '').split(',');

  names.forEach((name, index) => joinOne(ctx, name, keys[index]));
}

function joinOne(ctx: CommandContext, name: string, key: string | undefined): void {
  const { server, user } = ctx;
  const limits = server.config.limits;

  if (!isValidChannel(name, limits.channellen)) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [name, 'No such channel']);
    return;
  }

  const existing = server.network.findChannel(name);

  if (existing?.has(user)) return;

  if (user.channels.size >= limits.maxchannels) {
    server.sendNumeric(user, Numeric.ERR_TOOMANYCHANNELS, [name, 'You have joined too many channels']);
    return;
  }

  if (existing) {
    const denial = checkJoinPermission(existing, user, key);
    if (denial) {
      server.sendNumeric(user, denial.code, [existing.name, denial.text]);
      return;
    }
  }

  const now = server.now();
  const { channel, created } = server.network.ensureChannel(name, now);

  // Whoever creates a channel is opped in it; ircu2 does the same.
  if (created) channel.modes.add('n').add('t');
  effectJoin(server, user, channel, created ? ['o'] : []);
  server.hub?.userJoined(user, channel, created);

  if (created) {
    server.deliver(
      user,
      message('MODE', [channel.name, ...modeArgs(channel)], { prefix: server.serverName }),
    );
  }

  sendTopic(server, user, channel, false);
  sendNames(server, user, channel);
}

interface JoinDenial {
  code: string;
  text: string;
}

function checkJoinPermission(channel: Channel, user: User, key: string | undefined): JoinDenial | undefined {
  const invited = channel.invited.has(fold(user.nick)) || user.invites.has(fold(channel.name));

  if (channel.key !== undefined && key !== channel.key) {
    return { code: Numeric.ERR_BADCHANNELKEY, text: 'Cannot join channel (+k)' };
  }
  if (channel.limit !== undefined && channel.size >= channel.limit) {
    return { code: Numeric.ERR_CHANNELISFULL, text: 'Cannot join channel (+l)' };
  }
  // An invite overrides +i and +b, matching every mainstream IRCd.
  if (invited) return undefined;

  if (channel.modes.has('i')) {
    return { code: Numeric.ERR_INVITEONLYCHAN, text: 'Cannot join channel (+i)' };
  }
  if (channel.isBanned(user)) {
    return { code: Numeric.ERR_BANNEDFROMCHAN, text: 'Cannot join channel (+b)' };
  }
  if (channel.modes.has('r') && user.account === undefined) {
    return { code: Numeric.ERR_BADCHANNELKEY, text: 'Cannot join channel (+r) - you must be logged in' };
  }
  return undefined;
}

function modeArgs(channel: Channel): string[] {
  const { modes, params } = channel.modeString(true);
  return [modes, ...params];
}

// ------------------------------------------------------------------- PART

function handlePart(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const reason = params[1] ?? '';

  for (const name of splitTargets(params[0]!, server.config.limits.maxtargets)) {
    const channel = server.network.findChannel(name);
    if (!channel) {
      server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [name, 'No such channel']);
      continue;
    }
    if (!channel.has(user)) {
      server.sendNumeric(user, Numeric.ERR_NOTONCHANNEL, [channel.name, "You're not on that channel"]);
      continue;
    }
    partChannel(server, user, channel, reason);
  }
}

function partChannel(server: IrcServer, user: User, channel: Channel, reason: string): void {
  const name = channel.name;
  effectPart(server, user, channel, reason);
  server.hub?.userParted(user, name, reason);
}

// ------------------------------------------------------------------ TOPIC

function handleTopic(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const channel = server.network.findChannel(params[0]!);

  if (!channel) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [params[0]!, 'No such channel']);
    return;
  }

  if (params.length < 2) {
    sendTopic(server, user, channel, true);
    return;
  }

  if (!channel.has(user)) {
    server.sendNumeric(user, Numeric.ERR_NOTONCHANNEL, [channel.name, "You're not on that channel"]);
    return;
  }
  if (channel.modes.has('t') && !channel.isOp(user)) {
    server.sendNumeric(user, Numeric.ERR_CHANOPRIVSNEEDED, [channel.name, "You're not channel operator"]);
    return;
  }

  const text = params[1]!.slice(0, server.config.limits.topiclen);
  const at = server.now();
  effectTopic(server, user.mask, channel, text, at);
  server.hub?.topicChanged(user, channel, text, at);
}

/** `explicit` distinguishes a TOPIC query (which reports "no topic") from a join. */
function sendTopic(server: IrcServer, user: User, channel: Channel, explicit: boolean): void {
  if (!channel.topic) {
    if (explicit) server.sendNumeric(user, Numeric.RPL_NOTOPIC, [channel.name, 'No topic is set']);
    return;
  }
  server.sendNumeric(user, Numeric.RPL_TOPIC, [channel.name, channel.topic.text]);
  server.sendNumeric(user, Numeric.RPL_TOPICWHOTIME, [
    channel.name,
    channel.topic.setBy,
    String(Math.floor(channel.topic.setAt / 1000)),
  ]);
}

// ------------------------------------------------------------------ NAMES

function handleNames(ctx: CommandContext): void {
  const { server, user, params } = ctx;

  if (params[0] === undefined) {
    for (const channel of user.channels) sendNames(server, user, channel);
    server.sendNumeric(user, Numeric.RPL_ENDOFNAMES, ['*', 'End of /NAMES list.']);
    return;
  }

  for (const name of splitTargets(params[0], server.config.limits.maxtargets)) {
    const channel = server.network.findChannel(name);
    if (channel && (!channel.isHidden || channel.has(user))) sendNames(server, user, channel);
    else server.sendNumeric(user, Numeric.RPL_ENDOFNAMES, [name, 'End of /NAMES list.']);
  }
}

/**
 * RPL_NAMREPLY, honouring `multi-prefix` and `userhost-in-names`.
 *
 * Names are packed into as many lines as needed rather than emitted one per
 * line: a 500-member channel would otherwise cost 500 messages.
 */
function sendNames(server: IrcServer, user: User, channel: Channel): void {
  const multiPrefix = user.hasCap(Cap.MULTI_PREFIX);
  const userhostInNames = user.hasCap(Cap.USERHOST_IN_NAMES);
  const symbol = channel.isSecret ? '@' : channel.isPrivate ? '*' : '=';

  // Budget for ":server 353 nick = #channel :" plus CRLF, so the assembled
  // line stays inside the 512-byte limit.
  const budget = 500 - server.serverName.length - user.nick.length - channel.name.length - 12;

  let current: string[] = [];
  let length = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    server.sendNumeric(user, Numeric.RPL_NAMREPLY, [symbol, channel.name, current.join(' ')]);
    current = [];
    length = 0;
  };

  for (const member of channel.members.keys()) {
    if (member.isInvisible && !channel.has(user) && member !== user) continue;

    const prefix = channel.prefixFor(member, multiPrefix);
    const entry = `${prefix}${userhostInNames ? member.mask : member.nick}`;

    if (current.length > 0 && length + entry.length + 1 > budget) flush();
    current.push(entry);
    length += entry.length + 1;
  }

  flush();
  server.sendNumeric(user, Numeric.RPL_ENDOFNAMES, [channel.name, 'End of /NAMES list.']);
}

// ----------------------------------------------------------------- INVITE

function handleInvite(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const targetNick = params[0]!;
  const channelName = params[1]!;

  const target = server.network.findUser(targetNick);
  if (!target) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHNICK, [targetNick, 'No such nick']);
    return;
  }

  const channel = server.network.findChannel(channelName);
  if (!channel) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [channelName, 'No such channel']);
    return;
  }
  if (!channel.has(user)) {
    server.sendNumeric(user, Numeric.ERR_NOTONCHANNEL, [channel.name, "You're not on that channel"]);
    return;
  }
  if (channel.has(target)) {
    server.sendNumeric(user, Numeric.ERR_USERONCHANNEL, [target.nick, channel.name, 'is already on channel']);
    return;
  }
  // Only +i channels restrict who may invite; elsewhere any member can.
  if (channel.modes.has('i') && !channel.isOp(user)) {
    server.sendNumeric(user, Numeric.ERR_CHANOPRIVSNEEDED, [channel.name, "You're not channel operator"]);
    return;
  }

  channel.invited.add(fold(target.nick));
  target.invites.add(fold(channel.name));

  server.sendNumeric(user, Numeric.RPL_INVITING, [target.nick, channel.name]);
  server.deliver(target, message('INVITE', [target.nick, channel.name], { prefix: user.mask }));

  if (target.isAway) {
    server.sendNumeric(user, Numeric.RPL_AWAY, [target.nick, target.awayMessage!]);
  }

  // invite-notify tells the channel's operators who invited whom.
  const notice = message('INVITE', [target.nick, channel.name], { prefix: user.mask });
  for (const member of channel.members.keys()) {
    if (member === user || !member.isLocal) continue;
    if (!member.hasCap(Cap.INVITE_NOTIFY)) continue;
    if (!channel.isOp(member)) continue;
    server.deliver(member, notice);
  }
}

// ------------------------------------------------------------------- KICK

function handleKick(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const channel = server.network.findChannel(params[0]!);

  if (!channel) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [params[0]!, 'No such channel']);
    return;
  }
  if (!channel.has(user)) {
    server.sendNumeric(user, Numeric.ERR_NOTONCHANNEL, [channel.name, "You're not on that channel"]);
    return;
  }
  if (!channel.isOp(user)) {
    server.sendNumeric(user, Numeric.ERR_CHANOPRIVSNEEDED, [channel.name, "You're not channel operator"]);
    return;
  }

  const reason = (params[2] ?? user.nick).slice(0, server.config.limits.kicklen);

  for (const nick of splitTargets(params[1]!, server.config.limits.maxtargets)) {
    const target = server.network.findUser(nick);
    if (!target || !channel.has(target)) {
      server.sendNumeric(user, Numeric.ERR_USERNOTINCHANNEL, [nick, channel.name, "They aren't on that channel"]);
      continue;
    }

    effectKick(server, user.mask, channel, target, reason);
    server.hub?.kicked(user, channel, target, reason);
  }
}

// ------------------------------------------------------------------- LIST

function handleList(ctx: CommandContext): void {
  const { server, user, params } = ctx;

  const requested = params[0] === undefined ? undefined : splitTargets(params[0], 64);
  const channels = requested
    ? requested.map((name) => server.network.findChannel(name)).filter((c): c is Channel => c !== undefined)
    : [...server.network.channels.values()];

  for (const channel of channels) {
    // Hidden channels are only listed to their own members.
    if (channel.isHidden && !channel.has(user)) continue;
    server.sendNumeric(user, Numeric.RPL_LIST, [
      channel.name,
      String(channel.size),
      channel.topic?.text ?? '',
    ]);
  }

  server.sendNumeric(user, Numeric.RPL_LISTEND, ['End of /LIST']);
}

register(
  { name: 'JOIN', minParams: 1, handler: handleJoin },
  { name: 'PART', minParams: 1, handler: handlePart },
  { name: 'TOPIC', minParams: 1, handler: handleTopic },
  { name: 'NAMES', minParams: 0, handler: handleNames },
  { name: 'INVITE', minParams: 2, handler: handleInvite },
  { name: 'KICK', minParams: 2, handler: handleKick },
  { name: 'LIST', minParams: 0, handler: handleList },
);

export { sendNames, partChannel };
