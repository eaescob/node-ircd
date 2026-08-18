import { message } from './message.ts';
import { Cap } from './caps/registry.ts';
import type { IrcServer } from './server.ts';
import type { Channel } from './state/channel.ts';
import type { User } from './state/user.ts';
import type { ModeChange } from './modes.ts';
import { formatModeChanges } from './modes.ts';

/**
 * State changes plus the local fan-out they imply.
 *
 * Every one of these has two callers: a command handler acting on a local
 * user, and the link layer applying the same event that arrived from a peer
 * server. Sharing the implementation is what stops the two from drifting —
 * the failure mode otherwise is a remote JOIN that updates the channel but
 * forgets to tell `extended-join` clients, and nobody notices for months.
 *
 * These functions deliberately do *not* propagate to links. The caller decides
 * that, because a local action goes to every link while a relayed one must not
 * go back to the link it came from.
 */

export function effectJoin(
  server: IrcServer,
  user: User,
  channel: Channel,
  modes: Iterable<string> = [],
): void {
  channel.join(user, server.now(), modes);

  const tags = server.buildTags(user);

  server.broadcastToChannel(channel, message('JOIN', [channel.name], { prefix: user.mask }), {
    excludeCap: Cap.EXTENDED_JOIN,
    tags,
  });

  server.broadcastToChannel(
    channel,
    message('JOIN', [channel.name, user.account ?? '*', user.realname], {
      prefix: user.mask,
      forceTrailing: true,
    }),
    { requireCap: Cap.EXTENDED_JOIN, tags },
  );
}

export function effectPart(server: IrcServer, user: User, channel: Channel, reason: string): void {
  const params = reason === '' ? [channel.name] : [channel.name, reason];

  // Broadcast before removing, so the departing user sees their own PART.
  server.broadcastToChannel(
    channel,
    message('PART', params, { prefix: user.mask, forceTrailing: reason !== '' }),
    { tags: server.buildTags(user) },
  );

  channel.part(user);
  server.network.reapChannel(channel);
}

export function effectKick(
  server: IrcServer,
  actorMask: string,
  channel: Channel,
  target: User,
  reason: string,
): void {
  server.broadcastToChannel(
    channel,
    message('KICK', [channel.name, target.nick, reason], { prefix: actorMask, forceTrailing: true }),
    { tags: server.buildTags(undefined) },
  );

  channel.part(target);
  server.network.reapChannel(channel);
}

export function effectTopic(
  server: IrcServer,
  actorMask: string,
  channel: Channel,
  text: string,
  at: number,
): void {
  channel.topic = text === '' ? undefined : { text, setBy: actorMask, setAt: at };

  server.broadcastToChannel(
    channel,
    message('TOPIC', [channel.name, text], { prefix: actorMask, forceTrailing: true }),
    { tags: server.buildTags(undefined) },
  );
}

/** Announces already-applied mode changes to the channel's local members. */
export function effectChannelModes(
  server: IrcServer,
  actorMask: string,
  channel: Channel,
  applied: readonly ModeChange[],
): void {
  if (applied.length === 0) return;

  const { modes, params } = formatModeChanges(applied);
  server.broadcastToChannel(
    channel,
    message('MODE', [channel.name, modes, ...params], { prefix: actorMask }),
    { tags: server.buildTags(undefined) },
  );
}
