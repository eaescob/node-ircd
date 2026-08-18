import { p10, Token } from './protocol.ts';
import type { IrcServer } from '../server.ts';
import type { User } from '../state/user.ts';
import type { LinkSession } from './session.ts';

/**
 * Nick collision resolution and KILL, per P10.
 *
 * A collision is two different users (different numnicks) holding the same
 * nick. Left unresolved it silently corrupts the nick index: the second user
 * displaces the first, which stays in its channels but becomes unreachable by
 * nick, so messages to that nick quietly reach the wrong person.
 */

export type CollisionOutcome = 'kill-existing' | 'kill-incoming' | 'kill-both';

export interface CollisionParty {
  ts: number;
  username: string;
  host: string;
}

/**
 * The P10 rules, which are not symmetric:
 *
 * - equal timestamps: kill both, because there is no basis to choose;
 * - different user@host: kill the *higher* timestamp — the newer claim loses;
 * - same user@host: kill the *lower* timestamp — this is one user reconnecting,
 *   and the older entry is the stale ghost, so the newer one wins.
 *
 * That last case looks backwards and is the one worth a test.
 */
export function resolveNickCollision(
  existing: CollisionParty,
  incoming: CollisionParty,
): CollisionOutcome {
  if (existing.ts === incoming.ts) return 'kill-both';

  const sameUserHost =
    existing.username.toLowerCase() === incoming.username.toLowerCase() &&
    existing.host.toLowerCase() === incoming.host.toLowerCase();

  if (sameUserHost) {
    return existing.ts < incoming.ts ? 'kill-existing' : 'kill-incoming';
  }
  return existing.ts > incoming.ts ? 'kill-existing' : 'kill-incoming';
}

/**
 * Removes a user network-wide.
 *
 * `info` is P10's `path (reason)` form. The local QUIT reason clients see is
 * `Killed (<info>)`, matching what other IRCds show.
 *
 * QUIT propagation is suppressed: a KILL already tells the network the user is
 * gone, and sending both would have peers process the same departure twice.
 */
export function killUser(
  server: IrcServer,
  user: User,
  info: string,
  except?: LinkSession | undefined,
): void {
  const reason = `Killed (${info})`;

  if (user.isLocal && user.transport && !user.transport.closed) {
    server.sendRaw(user, `ERROR :Closing Link: ${user.nick} (${reason})`);
    user.transport.close(reason);
  }

  server.finishQuit(user, reason, false);
  server.hub?.kill(user.numnick, info, except);
}

/**
 * Kills a user we have *not* added to our state — the losing side of a
 * collision at introduction time.
 *
 * There is nothing local to remove, so this only tells the network. A kill is
 * addressed by numnick, so it reaches the right user whichever direction it
 * travels; the spec calls this out explicitly.
 */
export function killUnknown(server: IrcServer, numnick: string, info: string): void {
  server.hub?.kill(numnick, info);
}

/** `<our server name> (<reason>)` — the initial value of a kill path. */
export function killPath(server: IrcServer, reason: string): string {
  return `${server.serverName} (${reason})`;
}

/**
 * Prepends the directly-linked server a kill arrived from, per P10, so the
 * path records the route: `host!nick`, then `server1!host!nick`, and so on.
 */
export function extendKillPath(session: LinkSession, info: string): string {
  return `${session.name}!${info}`;
}

/** Wire form of a KILL. */
export function killLine(source: string, numnick: string, info: string): string {
  return p10(source, Token.KILL, [numnick, info], true);
}
