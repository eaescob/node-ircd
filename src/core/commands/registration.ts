import { equalNames, isValidNick } from '../casemap.ts';
import { message } from '../message.ts';
import { applySetname } from '../events.ts';
import { Numeric } from '../numerics.ts';
import { register, type CommandContext } from './index.ts';

function handleNick({ server, user, params }: CommandContext): void {
  const requested = params[0];

  if (requested === undefined || requested === '') {
    server.sendNumeric(user, Numeric.ERR_NONICKNAMEGIVEN, ['No nickname given']);
    return;
  }

  if (!isValidNick(requested, server.config.limits.nicklen)) {
    server.sendNumeric(user, Numeric.ERR_ERRONEUSNICKNAME, [requested, 'Erroneous nickname']);
    return;
  }

  const existing = server.network.findUser(requested);
  if (existing && existing !== user) {
    server.sendNumeric(user, Numeric.ERR_NICKNAMEINUSE, [requested, 'Nickname is already in use']);
    return;
  }

  // A pure case change (bob -> Bob) is still a NICK the network must see, so it
  // is not short-circuited here; only an exact no-op is.
  if (existing === user && user.nick === requested) return;

  if (user.isRegistered) {
    // A case-only change keeps the existing timestamp, per P10 — advancing it
    // would let a user win a nick collision just by re-casing their nick.
    if (!equalNames(user.nick, requested)) user.nickTs = server.now();

    // The source is the mask as it was *before* the change, which is how
    // clients correlate the rename to the user they already know about.
    const notice = message('NICK', [requested], { prefix: user.mask });
    const tags = server.buildTags(user);
    server.network.bindNick(user, requested);
    server.broadcastToCommon(user, notice, { tags });
    server.hub?.nickChanged(user, requested, user.nickTs);
    return;
  }

  server.network.bindNick(user, requested);
  user.nickTs = server.now();
  server.completeRegistration(user);
}

function handleUser({ server, user, params }: CommandContext): void {
  const username = params[0]!;
  const realname = params[3] ?? '';

  // ircu2 prefixes an unidented username with '~'. Ident lookups are not
  // implemented, so every username is marked unverified.
  user.username = `~${username.slice(0, 10).replace(/[^\w.\-\[\]\\^{}|`]/g, '')}`;
  user.realUsername = user.username;
  user.realname = realname.slice(0, 50);

  server.completeRegistration(user);
}

function handlePass({ user, params }: CommandContext): void {
  // Retained for connection classes and server links; unused by client auth,
  // which goes through SASL.
  user.password = params[0]!;
}

function handleQuit({ server, user, params }: CommandContext): void {
  const reason = params[0] ?? user.nick;
  server.quit(user, `Quit: ${reason}`, 'Quit');
}

function handlePing({ server, user, params }: CommandContext): void {
  const token = params[0];
  if (token === undefined) {
    server.sendNumeric(user, Numeric.ERR_NOORIGIN, ['No origin specified']);
    return;
  }
  // The token is echoed in the trailing parameter; clients match on it.
  server.deliver(user, message('PONG', [server.serverName, token], { prefix: server.serverName }));
}

function handlePong({ user }: CommandContext): void {
  user.awaitingPong = false;
}

function handleSetname({ server, user, params }: CommandContext): void {
  // Clients that negotiated setname get a live event; everyone else sees the
  // new realname the next time they run WHOIS. Propagation to links is handled
  // inside applySetname, and only reaches peers that support the extension.
  applySetname(server, user, params[0]!.slice(0, 50));
}

register(
  { name: 'NICK', minParams: 0, handler: handleNick, allowUnregistered: true },
  { name: 'USER', minParams: 4, handler: handleUser, allowUnregistered: true, unregisteredOnly: true },
  { name: 'PASS', minParams: 1, handler: handlePass, allowUnregistered: true, unregisteredOnly: true },
  { name: 'QUIT', minParams: 0, handler: handleQuit, allowUnregistered: true },
  { name: 'PING', minParams: 0, handler: handlePing, allowUnregistered: true },
  { name: 'PONG', minParams: 0, handler: handlePong, allowUnregistered: true },
  { name: 'SETNAME', minParams: 1, handler: handleSetname },
);
