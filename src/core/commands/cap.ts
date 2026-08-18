import { message } from '../message.ts';
import { advertisedCaps, chunkCapTokens, isAvailable } from '../caps/registry.ts';
import { register, type CommandContext } from './index.ts';

/**
 * CAP negotiation (IRCv3 capability-negotiation, versions 301 and 302).
 *
 * Any CAP subcommand other than END suspends registration until CAP END
 * arrives, which is what lets a client complete SASL before it is welcomed.
 */
function handleCap(ctx: CommandContext): void {
  const { server, user, params } = ctx;
  const subcommand = (params[0] ?? '').toUpperCase();
  const target = user.nick === '*' ? '*' : user.nick;

  switch (subcommand) {
    case 'LS': {
      const version = Number.parseInt(params[1] ?? '', 10);
      if (Number.isFinite(version)) user.capVersion = Math.max(user.capVersion, version);
      if (!user.isRegistered) user.capNegotiating = true;

      const tokens = advertisedCaps(server.capContext(user), user.capVersion >= 302);
      sendCapList(ctx, target, 'LS', tokens);
      return;
    }

    case 'LIST': {
      sendCapList(ctx, target, 'LIST', [...user.caps]);
      return;
    }

    case 'REQ': {
      if (!user.isRegistered) user.capNegotiating = true;

      const requested = (params[1] ?? '').split(' ').filter((token) => token !== '');
      const context = server.capContext(user);

      // The request is all-or-nothing: if any single capability is unknown or
      // unavailable, the whole set is NAKed and none are applied.
      const acceptable = requested.every((token) => {
        const name = token.startsWith('-') ? token.slice(1) : token;
        return token.startsWith('-') ? true : isAvailable(name, context);
      });

      if (!acceptable || requested.length === 0) {
        server.deliver(user, message('CAP', [target, 'NAK', requested.join(' ')], { prefix: server.serverName, forceTrailing: true }));
        return;
      }

      for (const token of requested) {
        if (token.startsWith('-')) user.caps.delete(token.slice(1));
        else user.caps.add(token);
      }

      server.deliver(
        user,
        message('CAP', [target, 'ACK', requested.join(' ')], { prefix: server.serverName, forceTrailing: true }),
      );
      return;
    }

    case 'END': {
      if (user.isRegistered) return;
      user.capNegotiating = false;
      server.completeRegistration(user);
      return;
    }

    default: {
      server.deliver(
        user,
        message('CAP', [target, 'NAK', params.join(' ')], { prefix: server.serverName, forceTrailing: true }),
      );
    }
  }
}

/**
 * Emits a CAP LS/LIST response, splitting long lists across lines with the `*`
 * continuation marker. Only CAP 302 clients understand multiline responses, so
 * older clients get a single (possibly truncated) line rather than a marker
 * they would misparse as a capability name.
 */
function sendCapList(ctx: CommandContext, target: string, subcommand: string, tokens: string[]): void {
  const { server, user } = ctx;

  if (user.capVersion < 302) {
    server.deliver(
      user,
      message('CAP', [target, subcommand, tokens.join(' ')], {
        prefix: server.serverName,
        forceTrailing: true,
      }),
    );
    return;
  }

  const chunks = chunkCapTokens(tokens);
  chunks.forEach((chunk, index) => {
    const isLast = index === chunks.length - 1;
    const params = isLast
      ? [target, subcommand, chunk.join(' ')]
      : [target, subcommand, '*', chunk.join(' ')];
    server.deliver(user, message('CAP', params, { prefix: server.serverName, forceTrailing: true }));
  });
}

register({ name: 'CAP', minParams: 1, handler: handleCap, allowUnregistered: true });
