import { equalNames, isChannelName } from '../casemap.ts';
import { message } from '../message.ts';
import { Numeric } from '../numerics.ts';
import {
  DEFAULT_CHANNEL_MODE_SPEC,
  USER_MODES_RESTRICTED,
  formatModeChanges,
  normalizeMask,
  parseChannelModes,
  parseUserModes,
  type ModeChange,
} from '../modes.ts';
import { effectChannelModes } from '../effects.ts';
import { register, type CommandContext } from './index.ts';
import type { Channel } from '../state/channel.ts';
import type { User } from '../state/user.ts';
import type { IrcServer } from '../server.ts';

function handleMode(ctx: CommandContext): void {
  const target = ctx.params[0]!;
  if (isChannelName(target)) channelMode(ctx, target);
  else userMode(ctx, target);
}

// ----------------------------------------------------------- channel modes

function channelMode(ctx: CommandContext, name: string): void {
  const { server, user, params } = ctx;
  const channel = server.network.findChannel(name);

  if (!channel) {
    server.sendNumeric(user, Numeric.ERR_NOSUCHCHANNEL, [name, 'No such channel']);
    return;
  }

  if (params.length < 2) {
    sendChannelModes(server, user, channel);
    return;
  }

  const result = parseChannelModes(
    params[1]!,
    params.slice(2),
    DEFAULT_CHANNEL_MODE_SPEC,
    server.config.limits.modesPerLine,
  );

  // A bare `MODE #chan b` is a ban-list query and needs no privileges.
  for (const mode of result.queries) {
    if (mode === 'b') sendBanList(server, user, channel);
  }

  for (const mode of result.unknown) {
    server.sendNumeric(user, Numeric.ERR_UNKNOWNMODE, [mode, `is unknown mode char to me for ${channel.name}`]);
  }

  if (result.changes.length === 0) return;

  if (!channel.has(user)) {
    server.sendNumeric(user, Numeric.ERR_NOTONCHANNEL, [channel.name, "You're not on that channel"]);
    return;
  }
  if (!channel.isOp(user)) {
    server.sendNumeric(user, Numeric.ERR_CHANOPRIVSNEEDED, [channel.name, "You're not channel operator"]);
    return;
  }

  const applied = applyChannelModes(server, user, channel, result.changes);
  if (applied.length === 0) return;

  effectChannelModes(server, user.mask, channel, applied);
  server.hub?.channelModes(user, channel, applied, (nick) => server.network.findUser(nick)?.numnick);
}

/** Applies changes, returning only those that actually altered state. */
function applyChannelModes(
  server: IrcServer,
  actor: User,
  channel: Channel,
  changes: readonly ModeChange[],
): ModeChange[] {
  const applied: ModeChange[] = [];
  const now = server.now();

  for (const change of changes) {
    const { adding, mode, param } = change;

    switch (mode) {
      case 'o':
      case 'v': {
        const target = param === undefined ? undefined : server.network.findUser(param);
        if (!target || !channel.has(target)) {
          server.sendNumeric(actor, Numeric.ERR_USERNOTINCHANNEL, [
            param ?? '*',
            channel.name,
            "They aren't on that channel",
          ]);
          continue;
        }
        const membership = channel.members.get(target)!;
        if (adding === membership.modes.has(mode)) continue;
        if (adding) membership.modes.add(mode);
        else membership.modes.delete(mode);
        // The parameter echoed back is the canonical nick, not what was typed.
        applied.push({ adding, mode, param: target.nick });
        break;
      }

      case 'b': {
        if (param === undefined) continue;
        const mask = normalizeMask(param);
        const changed = adding
          ? channel.bans.length < server.config.limits.maxbans &&
            channel.addBan(mask, actor.mask, now)
          : channel.removeBan(mask);
        if (changed) applied.push({ adding, mode, param: mask });
        break;
      }

      case 'k': {
        if (adding) {
          if (param === undefined) continue;
          // ircu2 refuses to overwrite an existing key; it must be removed first.
          if (channel.key !== undefined) {
            server.sendNumeric(actor, Numeric.ERR_KEYSET, [channel.name, 'Channel key already set']);
            continue;
          }
          channel.key = param;
          applied.push({ adding, mode, param });
        } else {
          if (channel.key === undefined) continue;
          // Removing a key echoes the old key, which is what clients expect.
          const old = channel.key;
          channel.key = undefined;
          applied.push({ adding, mode, param: old });
        }
        break;
      }

      case 'l': {
        if (adding) {
          const limit = Number.parseInt(param ?? '', 10);
          if (!Number.isFinite(limit) || limit < 1) continue;
          if (channel.limit === limit) continue;
          channel.limit = limit;
          applied.push({ adding, mode, param: String(limit) });
        } else {
          if (channel.limit === undefined) continue;
          channel.limit = undefined;
          applied.push({ adding, mode, param: undefined });
        }
        break;
      }

      default: {
        if (adding === channel.modes.has(mode)) continue;
        if (adding) channel.modes.add(mode);
        else channel.modes.delete(mode);
        applied.push({ adding, mode, param: undefined });
      }
    }
  }

  return applied;
}

function sendChannelModes(server: IrcServer, user: User, channel: Channel): void {
  // The key is a secret: only members see it.
  const { modes, params } = channel.modeString(channel.has(user));
  server.sendNumeric(user, Numeric.RPL_CHANNELMODEIS, [channel.name, modes, ...params]);
  server.sendNumeric(user, Numeric.RPL_CREATIONTIME, [
    channel.name,
    String(Math.floor(channel.createdAt / 1000)),
  ]);
}

function sendBanList(server: IrcServer, user: User, channel: Channel): void {
  for (const ban of channel.bans) {
    server.sendNumeric(user, Numeric.RPL_BANLIST, [
      channel.name,
      ban.mask,
      ban.setBy,
      String(Math.floor(ban.setAt / 1000)),
    ]);
  }
  server.sendNumeric(user, Numeric.RPL_ENDOFBANLIST, [channel.name, 'End of Channel Ban List']);
}

// -------------------------------------------------------------- user modes

function userMode(ctx: CommandContext, targetNick: string): void {
  const { server, user, params } = ctx;

  if (!equalNames(targetNick, user.nick)) {
    server.sendNumeric(user, Numeric.ERR_USERSDONTMATCH, ["Can't change mode for other users"]);
    return;
  }

  if (params.length < 2) {
    server.sendNumeric(user, Numeric.RPL_UMODEIS, [user.modeString() || '+']);
    return;
  }

  const result = parseUserModes(params.slice(1).join(''));

  for (const mode of result.unknown) {
    server.sendNumeric(user, Numeric.ERR_UMODEUNKNOWNFLAG, [`Unknown MODE flag ${mode}`]);
  }

  const applied: ModeChange[] = [];

  for (const change of result.changes) {
    // +o, +r, +x and friends are granted by the server or services, never
    // self-assigned. Deopping yourself is allowed.
    if (USER_MODES_RESTRICTED.includes(change.mode) && change.adding) continue;
    if (change.adding === user.modes.has(change.mode)) continue;

    if (change.adding) user.modes.add(change.mode);
    else user.modes.delete(change.mode);
    applied.push(change);
  }

  if (applied.length === 0) return;

  const { modes } = formatModeChanges(applied);
  server.deliver(user, message('MODE', [user.nick, modes], { prefix: user.nick }));
  server.hub?.userModes(user, modes);
}

register({ name: 'MODE', minParams: 1, handler: handleMode });
