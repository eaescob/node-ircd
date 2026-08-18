import { fold, isChannelName } from '../casemap.ts';
import { Numeric } from '../numerics.ts';
import { maskToRegExp } from '../modes.ts';
import { Cap } from '../caps/registry.ts';
import { applyAway } from '../events.ts';
import { register, splitTargets, type CommandContext } from './index.ts';
import type { Channel } from '../state/channel.ts';
import type { User } from '../state/user.ts';
import type { IrcServer } from '../server.ts';

// -------------------------------------------------------------------- WHO

function handleWho(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const target = params[0] ?? '*';
  const operOnly = params[1] === 'o';

  const seen = new Set<User>();
  const channel = isChannelName(target) ? server.network.findChannel(target) : undefined;

  if (channel) {
    // Members of a hidden channel are only visible to fellow members.
    if (!channel.isHidden || channel.has(user)) {
      for (const member of channel.members.keys()) {
        if (operOnly && !member.isOper) continue;
        if (!isVisibleTo(member, user)) continue;
        sendWhoReply(server, user, member, channel);
        seen.add(member);
      }
    }
  } else {
    const pattern = maskToRegExp(target === '*' ? '*' : target);
    for (const candidate of server.network.users.values()) {
      if (!candidate.isRegistered) continue;
      if (operOnly && !candidate.isOper) continue;
      if (!isVisibleTo(candidate, user)) continue;
      // maskToRegExp folds its input, so the subject must be folded to match.
      if (!pattern.test(fold(candidate.nick)) && !pattern.test(fold(candidate.host))) continue;
      if (seen.has(candidate)) continue;
      sendWhoReply(server, user, candidate, sharedChannel(candidate, user));
      seen.add(candidate);
    }
  }

  server.sendNumeric(user, Numeric.RPL_ENDOFWHO, [target, 'End of /WHO list.']);
}

/** Invisible users are hidden from anyone who shares no channel with them. */
function isVisibleTo(subject: User, viewer: User): boolean {
  if (subject === viewer || !subject.isInvisible) return true;
  for (const channel of subject.channels) if (channel.has(viewer)) return true;
  return false;
}

function sharedChannel(subject: User, viewer: User): Channel | undefined {
  for (const channel of subject.channels) {
    if (channel.has(viewer) && !channel.isHidden) return channel;
  }
  for (const channel of subject.channels) if (!channel.isHidden) return channel;
  return undefined;
}

function sendWhoReply(server: IrcServer, viewer: User, subject: User, channel: Channel | undefined): void {
  // multi-prefix applies to WHO's flag field just as it does to NAMES.
  const status = channel ? channel.prefixFor(subject, viewer.hasCap(Cap.MULTI_PREFIX)) : '';
  const flags = `${subject.isAway ? 'G' : 'H'}${subject.isOper ? '*' : ''}${status}`;

  server.sendNumeric(viewer, Numeric.RPL_WHOREPLY, [
    channel?.name ?? '*',
    subject.username,
    subject.host,
    server.network.serverName(subject.serverNumeric),
    subject.nick,
    flags,
    `0 ${subject.realname}`,
  ]);
}

// ------------------------------------------------------------------ WHOIS

function handleWhois(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  // `WHOIS <server> <nick>` targets a specific server; we only have one view.
  const query = params.length > 1 ? params[1]! : params[0]!;

  for (const nick of splitTargets(query, 16)) {
    const subject = server.network.findUser(nick);
    if (!subject || !subject.isRegistered) {
      server.sendNumeric(user, Numeric.ERR_NOSUCHNICK, [nick, 'No such nick']);
      continue;
    }

    server.sendNumeric(user, Numeric.RPL_WHOISUSER, [
      subject.nick,
      subject.username,
      subject.host,
      '*',
      subject.realname,
    ]);

    const channels = visibleChannels(subject, user);
    if (channels.length > 0) {
      server.sendNumeric(user, Numeric.RPL_WHOISCHANNELS, [subject.nick, channels.join(' ')]);
    }

    server.sendNumeric(user, Numeric.RPL_WHOISSERVER, [
      subject.nick,
      server.network.serverName(subject.serverNumeric),
      server.network.servers.get(subject.serverNumeric)?.description ?? server.config.server.description,
    ]);

    if (subject.isAway) {
      server.sendNumeric(user, Numeric.RPL_AWAY, [subject.nick, subject.awayMessage!]);
    }
    if (subject.isOper) {
      server.sendNumeric(user, Numeric.RPL_WHOISOPERATOR, [subject.nick, 'is an IRC Operator']);
    }
    if (subject.account !== undefined) {
      server.sendNumeric(user, Numeric.RPL_WHOISACCOUNT, [
        subject.nick,
        subject.account,
        'is logged in as',
      ]);
    }

    // Idle time is only meaningful for users on this server.
    if (subject.isLocal) {
      server.sendNumeric(user, Numeric.RPL_WHOISIDLE, [
        subject.nick,
        String(Math.floor((server.now() - subject.lastActivity) / 1000)),
        String(Math.floor(subject.signonTime / 1000)),
        'seconds idle, signon time',
      ]);
    }

    server.sendNumeric(user, Numeric.RPL_ENDOFWHOIS, [subject.nick, 'End of /WHOIS list.']);
  }
}

function visibleChannels(subject: User, viewer: User): string[] {
  const out: string[] = [];
  for (const channel of subject.channels) {
    if (channel.isHidden && !channel.has(viewer)) continue;
    out.push(`${channel.prefixFor(subject, viewer.hasCap(Cap.MULTI_PREFIX))}${channel.name}`);
  }
  return out;
}

// ----------------------------------------------------------------- WHOWAS

function handleWhowas(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const nick = params[0]!;
  const count = Number.parseInt(params[1] ?? '', 10);
  const entries = server.network.whowas(nick, Number.isFinite(count) && count > 0 ? count : 8);

  if (entries.length === 0) {
    server.sendNumeric(user, Numeric.ERR_WASNOSUCHNICK, [nick, 'There was no such nickname']);
  }

  for (const entry of entries) {
    server.sendNumeric(user, Numeric.RPL_WHOWASUSER, [
      entry.nick,
      entry.username,
      entry.host,
      '*',
      entry.realname,
    ]);
  }

  server.sendNumeric(user, Numeric.RPL_ENDOFWHOWAS, [nick, 'End of WHOWAS']);
}

// ------------------------------------------------------------------- AWAY

function handleAway(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const text = params[0];

  if (text === undefined || text === '') {
    applyAway(server, user, undefined);
    server.sendNumeric(user, Numeric.RPL_UNAWAY, ['You are no longer marked as being away']);
    return;
  }

  applyAway(server, user, text.slice(0, server.config.limits.awaylen));
  server.sendNumeric(user, Numeric.RPL_NOWAWAY, ['You have been marked as being away']);
}

// -------------------------------------------------------- ISON / USERHOST

function handleIson(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  // ISON takes a space-separated list, which may also arrive as a trailing param.
  const nicks = params.flatMap((param) => param.split(' ')).filter((nick) => nick !== '');

  const present = nicks
    .map((nick) => server.network.findUser(nick))
    .filter((found): found is User => found !== undefined && found.isRegistered)
    .map((found) => found.nick);

  server.sendNumeric(user, Numeric.RPL_ISON, [present.join(' ')]);
}

function handleUserhost(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const nicks = params.flatMap((param) => param.split(' ')).filter((nick) => nick !== '').slice(0, 5);

  const replies: string[] = [];
  for (const nick of nicks) {
    const subject = server.network.findUser(nick);
    if (!subject || !subject.isRegistered) continue;
    replies.push(`${subject.nick}${subject.isOper ? '*' : ''}=${subject.isAway ? '-' : '+'}${subject.username}@${subject.host}`);
  }

  server.sendNumeric(user, Numeric.RPL_USERHOST, [replies.join(' ')]);
}

// ------------------------------------------------------------ MOTD/LUSERS

function handleMotd(ctx: CommandContext): void {
  ctx.server.sendMotd(ctx.user);
}

function handleLusers(ctx: CommandContext): void {
  ctx.server.sendLusers(ctx.user);
}

register(
  { name: 'WHO', minParams: 0, handler: handleWho },
  { name: 'WHOIS', minParams: 1, handler: handleWhois },
  { name: 'WHOWAS', minParams: 1, handler: handleWhowas },
  { name: 'AWAY', minParams: 0, handler: handleAway },
  { name: 'ISON', minParams: 1, handler: handleIson },
  { name: 'USERHOST', minParams: 1, handler: handleUserhost },
  { name: 'MOTD', minParams: 0, handler: handleMotd },
  { name: 'LUSERS', minParams: 0, handler: handleLusers },
);
