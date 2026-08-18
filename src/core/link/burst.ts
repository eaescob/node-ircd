import {
  encodeIp,
  formatBurstMembers,
  p10,
  toP10Time,
  Token,
  type BurstMember,
} from './protocol.ts';
import { PREFIX_MODES, USER_MODE_PARAM_ORDER } from '../modes.ts';
import type { IrcServer } from '../server.ts';
import type { User } from '../state/user.ts';
import type { LinkSession } from './session.ts';

/**
 * Serializes everything this server knows into P10 burst lines.
 *
 * Order matters and is not cosmetic: servers must precede the users on them,
 * and users must precede the channels that reference them by numnick. A peer
 * applying these in order never has to hold a forward reference.
 */
export function serializeBurst(server: IrcServer, session: LinkSession): string[] {
  const lines: string[] = [];
  const local = server.network.localServer;

  // 1. Every server we know about, except the peer's own subtree (it knows
  //    those already, and echoing them back would look like a duplicate link).
  for (const remote of server.network.servers.values()) {
    if (remote.numeric === local.numeric) continue;
    if (session.reachable.has(remote.numeric)) continue;

    lines.push(
      p10(local.numeric, Token.SERVER, [
        remote.name,
        String(remote.hopcount + 1),
        toP10Time(server.startedAt),
        toP10Time(server.now()),
        'J10',
        `${remote.numeric}]]]`,
        '+h',
        remote.description,
      ]),
    );
  }

  // 2. Users, grouped implicitly by their owning server via the line source.
  for (const user of server.network.byNumnick.values()) {
    if (!user.isRegistered) continue;
    if (session.reachable.has(user.serverNumeric)) continue;

    lines.push(serializeUser(user));
  }

  // 3. Channels, with members and bans.
  for (const channel of server.network.channels.values()) {
    if (channel.size === 0) continue;

    const params: string[] = [channel.name, toP10Time(channel.createdAt)];

    const { modes, params: modeParams } = channel.modeString(true);
    if (modes !== '+') {
      params.push(modes, ...modeParams);
    }

    const members: BurstMember[] = [];
    for (const [user, membership] of channel.members) {
      // Emit prefix modes in a canonical order so both ends agree on the run
      // compression; a Set's iteration order is insertion order, not rank.
      const memberModes = PREFIX_MODES.split('').filter((mode) => membership.modes.has(mode)).join('');
      members.push({ numnick: user.numnick, modes: memberModes });
    }
    params.push(formatBurstMembers(members));

    const hasBans = channel.bans.length > 0;
    if (hasBans) {
      params.push(`%${channel.bans.map((ban) => ban.mask).join(' ')}`);
    }

    lines.push(p10(local.numeric, Token.BURST, params, hasBans));

    // The topic is not part of BURST — P10 carries it as its own TOPIC message,
    // which must follow the BURST so the channel already exists on the far side.
    if (channel.topic) {
      lines.push(
        p10(
          local.numeric,
          Token.TOPIC,
          [
            channel.name,
            toP10Time(channel.createdAt),
            toP10Time(channel.topic.setAt),
            channel.topic.text,
          ],
          true,
        ),
      );
    }
  }

  lines.push(p10(local.numeric, Token.END_OF_BURST, []));
  return lines;
}

/**
 * `<server> N <nick> <hops> <ts> <user> <host> [+modes [params...]] <ip> <numnick> :<realname>`
 *
 * A `+h` cloak is announced by sending the *cloaked* ident and host in the
 * normal fields and the same pair again as the `+h` parameter, which is what
 * asuka and Nefarious do — the receiving server then knows the visible host is
 * assigned rather than real.
 */
export function serializeUser(user: User, ipv6Supported = true): string {
  const params: string[] = [
    user.nick,
    '1',
    // The TS is when the nick last changed, not when the user connected —
    // collision resolution compares exactly this value.
    toP10Time(user.nickTs),
    user.username,
    user.host,
  ];

  const modes = [...user.modes].sort().join('');
  if (modes !== '') {
    params.push(`+${modes}`);
    // Parameters follow in the order P10 mandates, not the order the modes
    // happen to appear in the string.
    for (const mode of USER_MODE_PARAM_ORDER) {
      if (!user.modes.has(mode)) continue;
      if (mode === 'r' && user.account !== undefined) params.push(user.account);
      else if (mode === 'h') params.push(`${user.username}@${user.host}`);
    }
  }

  params.push(encodeIp(user.ip, ipv6Supported), user.numnick, user.realname);
  return p10(user.serverNumeric, Token.NICK, params, true);
}
