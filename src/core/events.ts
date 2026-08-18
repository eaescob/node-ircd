import { message } from './message.ts';
import { Cap } from './caps/registry.ts';
import type { IrcServer } from './server.ts';
import type { User } from './state/user.ts';

/**
 * State changes that other users learn about through an IRCv3 capability.
 *
 * These live together, and away from the commands that trigger them, because
 * each has two audiences: clients that negotiated the capability get a live
 * event, and clients that did not simply see the new value the next time they
 * ask. Phase 3's link layer calls exactly these functions when the equivalent
 * event arrives from a peer server, so local and remote changes fan out
 * identically.
 */

export function applyAccount(
  server: IrcServer,
  user: User,
  account: string | undefined,
  accountId?: number | undefined,
): void {
  user.account = account;
  user.accountId = accountId;
  if (account === undefined) user.modes.delete('r');
  else user.modes.add('r');

  if (!user.isRegistered) return;

  server.broadcastToCommon(user, message('ACCOUNT', [account ?? '*'], { prefix: user.mask }), {
    skip: user,
    requireCap: Cap.ACCOUNT_NOTIFY,
    tags: server.buildTags(user),
  });

  if (user.isLocal) server.hub?.accountChanged(user, server.config.server.numeric);
}

export function applyAway(server: IrcServer, user: User, awayMessage: string | undefined): void {
  user.awayMessage = awayMessage;

  server.broadcastToCommon(user, message('AWAY', awayMessage === undefined ? [] : [awayMessage], {
    prefix: user.mask,
    forceTrailing: awayMessage !== undefined,
  }), {
    skip: user,
    requireCap: Cap.AWAY_NOTIFY,
    tags: server.buildTags(user),
  });

  if (user.isLocal) server.hub?.awayChanged(user, awayMessage);
}

/**
 * Changes a user's visible ident and/or host.
 *
 * Clients without `chghost` are not told at all — the alternative some servers
 * use, faking a QUIT/JOIN pair, is far more disruptive than a stale hostmask.
 *
 * On the wire this is user mode `+h user@host`, the ircu-lineage mechanism,
 * which means it interoperates with asuka and Nefarious without an extension.
 * `propagate` is false when the change *arrived* from a link, since the link
 * layer relays the original message itself.
 */
export function applyChghost(
  server: IrcServer,
  user: User,
  username: string,
  host: string,
  propagate = true,
): void {
  if (user.username === username && user.host === host) return;

  const notice = message('CHGHOST', [username, host], { prefix: user.mask });
  const tags = server.buildTags(user);

  user.username = username;
  user.host = host;
  user.modes.add('h');

  server.broadcastToCommon(user, notice, { requireCap: Cap.CHGHOST, tags });
  if (propagate) server.hub?.chghost(user);
}

/** Reverts a `+h` cloak back to the ident and host the user connected with. */
export function clearChghost(server: IrcServer, user: User, propagate = true): void {
  if (!user.modes.has('h')) return;

  user.modes.delete('h');
  const notice = message('CHGHOST', [user.realUsername, user.realHost], { prefix: user.mask });
  const tags = server.buildTags(user);

  user.username = user.realUsername;
  user.host = user.realHost;

  server.broadcastToCommon(user, notice, { requireCap: Cap.CHGHOST, tags });
  if (propagate) server.hub?.chghostCleared(user);
}

/**
 * Changes a user's realname.
 *
 * Unlike chghost there is no P10 representation for this, so propagation only
 * reaches peers that advertised the extension flag. Within one server it works
 * regardless.
 */
export function applySetname(server: IrcServer, user: User, realname: string, propagate = true): void {
  user.realname = realname;

  server.broadcastToCommon(user, message('SETNAME', [realname], { prefix: user.mask, forceTrailing: true }), {
    requireCap: Cap.SETNAME,
    tags: server.buildTags(user),
  });

  if (propagate) server.hub?.setname(user);
}
