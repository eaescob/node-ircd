import { message } from '../message.ts';
import { Numeric } from '../numerics.ts';
import { applyAccount, applyChghost } from '../events.ts';
import { register, type CommandContext } from './index.ts';

/** AUTHENTICATE payloads are chunked at 400 bytes; a 400-byte chunk means more follows. */
const CHUNK_SIZE = 400;
/** Refuse absurd payloads rather than buffering unboundedly. */
const MAX_PAYLOAD = 8192;

async function handleAuthenticate(ctx: CommandContext): Promise<void> {
  const { server, user, params } = ctx;
  const provider = server.sasl;
  const argument = params[0]!;

  if (!provider) {
    server.sendNumeric(user, Numeric.ERR_SASLFAIL, ['SASL authentication is not available on this server']);
    return;
  }

  if (argument === '*') {
    user.sasl = undefined;
    server.sendNumeric(user, Numeric.ERR_SASLABORTED, ['SASL authentication aborted']);
    return;
  }

  if (user.account !== undefined) {
    server.sendNumeric(user, Numeric.ERR_SASLALREADY, ['You have already authenticated using SASL']);
    return;
  }

  // First AUTHENTICATE selects a mechanism; subsequent ones carry the payload.
  if (!user.sasl) {
    const mechanism = argument.toUpperCase();
    if (!provider.mechanisms.includes(mechanism)) {
      server.sendNumeric(user, Numeric.RPL_SASLMECHS, [
        provider.mechanisms.join(','),
        'are available SASL mechanisms',
      ]);
      server.sendNumeric(user, Numeric.ERR_SASLFAIL, ['SASL authentication failed']);
      return;
    }

    user.sasl = { mechanism, buffer: '' };
    // An empty '+' tells the client to send its response.
    server.deliver(user, message('AUTHENTICATE', ['+']));
    return;
  }

  const session = user.sasl;

  if (session.buffer.length + argument.length > MAX_PAYLOAD) {
    user.sasl = undefined;
    server.sendNumeric(user, Numeric.ERR_SASLTOOLONG, ['SASL message too long']);
    return;
  }

  if (argument !== '+') session.buffer += argument;

  // A chunk shorter than 400 bytes (or a bare '+') terminates the payload.
  if (argument.length === CHUNK_SIZE) return;

  const encoded = session.buffer;
  user.sasl = undefined;

  let payload: string;
  try {
    payload = decodeBase64(encoded);
  } catch {
    server.sendNumeric(user, Numeric.ERR_SASLFAIL, ['SASL authentication failed']);
    return;
  }

  const result = await provider.authenticate(session.mechanism, payload, {
    secure: user.transport?.remote.secure ?? false,
    ip: user.ip,
  });

  if (!result.ok) {
    server.sendNumeric(user, Numeric.ERR_SASLFAIL, [`SASL authentication failed: ${result.reason}`]);
    return;
  }

  applyAccount(server, user, result.identity.account, result.identity.accountId);

  // The account system decides the host, not the user — there is no `+x` to
  // set. If cservice supplied one (via a JWT claim or the configured
  // template), it is applied here and announced as a normal chghost.
  if (result.identity.host !== undefined) {
    applyChghost(server, user, user.username, result.identity.host);
  }

  server.sendNumeric(user, Numeric.RPL_LOGGEDIN, [
    user.mask,
    result.identity.account,
    `You are now logged in as ${result.identity.account}`,
  ]);
  server.sendNumeric(user, Numeric.RPL_SASLSUCCESS, ['SASL authentication successful']);
}

function decodeBase64(input: string): string {
  if (input === '') return '';
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // SASL payloads are UTF-8 with NUL separators, so decode rather than reuse
  // the latin1 string atob produced.
  return new TextDecoder().decode(bytes);
}

register({ name: 'AUTHENTICATE', minParams: 1, handler: handleAuthenticate, allowUnregistered: true });
