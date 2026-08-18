import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.ts';
import { CserviceSaslProvider, parsePlain, splitOtp } from '../src/core/sasl/cservice.ts';
import { configSchema, type CserviceConfig } from '../src/config/schema.ts';
import type { SaslProvider, SaslResult } from '../src/core/sasl/provider.ts';
// Type-only; the runtime calls use the global `crypto`. See core/sasl/cservice.ts.
import type { webcrypto } from 'node:crypto';

type CryptoKeyPair = webcrypto.CryptoKeyPair;

/** Records what it was asked, so the SASL command layer can be tested alone. */
class StubProvider implements SaslProvider {
  readonly mechanisms = ['PLAIN'];
  readonly calls: Array<{ mechanism: string; payload: string }> = [];
  readonly #result: SaslResult;

  // Node's type-stripping runs erasable syntax only, so no parameter properties.
  constructor(result: SaslResult) {
    this.#result = result;
  }

  async authenticate(mechanism: string, payload: string): Promise<SaslResult> {
    this.calls.push({ mechanism, payload });
    return this.#result;
  }
}

function plainPayload(account: string, password: string): string {
  return Buffer.from(`\0${account}\0${password}`, 'utf8').toString('base64');
}

const success: SaslResult = { ok: true, identity: { account: 'AliceAcct', accountId: 42 } };

// ---------------------------------------------------------- cservice fixtures

/**
 * A real RSA keypair, so the provider's JWKS verification is genuinely
 * exercised rather than stubbed out. Signing is the part most likely to be
 * quietly wrong.
 */
const KEY_ID = 'test-key';
const keyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;

const publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: KEY_ID };

function base64Url(bytes: Uint8Array | string): string {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signedJwt(claims: Record<string, unknown>): Promise<string> {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KEY_ID }));
  const payload = base64Url(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...claims }),
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

function cserviceConfig(overrides: Record<string, unknown>): CserviceConfig {
  return configSchema.shape.cservice.unwrap().parse({
    enabled: true,
    baseUrl: 'https://api.test',
    ...overrides,
  });
}

/** Serves the login response and a JWKS containing our public key. */
function stubFetch(loginBody: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes('jwks.json') ? { keys: [publicJwk] } : loginBody;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

test('SASL is advertised only when a provider is configured', () => {
  const without = createHarness();
  const plain = without.connect('c1');
  plain.send('CAP LS 302');
  assert.ok(!plain.saw('sasl'));

  const withProvider = createHarness({ sasl: new StubProvider(success) });
  const client = withProvider.connect('c2');
  client.send('CAP LS 302');
  assert.ok(client.saw('sasl=PLAIN'), 'the mechanism list is the cap value');
});

test('a successful PLAIN exchange logs the user in before registration', async () => {
  const provider = new StubProvider(success);
  const h = createHarness({ sasl: provider });
  const client = h.connect('c1');

  client.send('CAP LS 302');
  client.send('CAP REQ :sasl');
  client.send('NICK alice');
  client.send('USER alice 0 * :Alice');
  await client.send('AUTHENTICATE PLAIN');

  assert.ok(client.saw('AUTHENTICATE +'), 'server asks for the response');

  await client.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'hunter2')}`);

  assert.deepEqual(provider.calls, [{ mechanism: 'PLAIN', payload: '\0AliceAcct\0hunter2' }]);
  assert.ok(client.saw(' 900 '), 'RPL_LOGGEDIN');
  assert.ok(client.saw(' 903 '), 'RPL_SASLSUCCESS');

  // Still chained behind the AUTHENTICATE that just resolved, so this one is
  // asynchronous too — which is exactly the ordering guarantee being relied on.
  await client.send('CAP END');
  assert.ok(client.saw(' 001 '));

  const user = h.server.network.findUser('alice')!;
  assert.equal(user.account, 'AliceAcct');
  assert.equal(user.accountId, 42);
  assert.ok(user.modes.has('r'), '+r marks an authenticated user');
});

test('a failed exchange returns 904 and leaves the user unauthenticated', async () => {
  const h = createHarness({ sasl: new StubProvider({ ok: false, reason: 'bad password' }) });
  const client = h.connect('c1');

  client.send('CAP LS 302');
  client.send('NICK alice');
  client.send('USER alice 0 * :Alice');
  await client.send('AUTHENTICATE PLAIN');
  client.reset();
  await client.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'wrong')}`);

  assert.ok(client.saw(' 904 '), 'ERR_SASLFAIL');
  assert.ok(client.saw('bad password'), 'the reason is surfaced to the user');

  client.send('CAP END');
  assert.equal(h.server.network.findUser('alice')!.account, undefined);
});

test('an unknown mechanism lists what is available', async () => {
  const h = createHarness({ sasl: new StubProvider(success) });
  const client = h.connect('c1');
  client.send('NICK alice');
  client.reset();

  await client.send('AUTHENTICATE SCRAM-SHA-256');
  assert.ok(client.saw(' 908 '), 'RPL_SASLMECHS');
  assert.ok(client.saw('PLAIN'));
  assert.ok(client.saw(' 904 '));
});

test('AUTHENTICATE * aborts the exchange', async () => {
  const h = createHarness({ sasl: new StubProvider(success) });
  const client = h.connect('c1');
  client.send('NICK alice');
  await client.send('AUTHENTICATE PLAIN');
  client.reset();

  await client.send('AUTHENTICATE *');
  assert.ok(client.saw(' 906 '), 'ERR_SASLABORTED');
});

test('authenticating twice is refused with 907', async () => {
  const h = createHarness({ sasl: new StubProvider(success) });
  const client = h.connect('c1');
  client.send('NICK alice');
  client.send('USER alice 0 * :Alice');
  await client.send('AUTHENTICATE PLAIN');
  await client.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'hunter2')}`);
  client.reset();

  await client.send('AUTHENTICATE PLAIN');
  assert.ok(client.saw(' 907 '), 'ERR_SASLALREADY');
});

test('a payload split across 400-byte chunks is reassembled', async () => {
  const provider = new StubProvider(success);
  const h = createHarness({ sasl: provider });
  const client = h.connect('c1');
  client.send('NICK alice');
  await client.send('AUTHENTICATE PLAIN');

  const password = 'p'.repeat(400);
  const encoded = plainPayload('AliceAcct', password);
  assert.ok(encoded.length > 400, 'the payload really does need chunking');

  for (let i = 0; i < encoded.length; i += 400) {
    await client.send(`AUTHENTICATE ${encoded.slice(i, i + 400)}`);
  }
  // A payload that is an exact multiple of 400 needs a terminating '+'.
  if (encoded.length % 400 === 0) await client.send('AUTHENTICATE +');

  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]!.payload, `\0AliceAcct\0${password}`);
});

test('a pipelined AUTHENTICATE and CAP END are processed in order', async () => {
  // A client is entitled to put its whole handshake in one TCP segment. If
  // CAP END were processed while the (asynchronous) authentication was still
  // in flight, registration would complete unauthenticated and the 900/903
  // would arrive after the welcome burst.
  let release: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const slow: SaslProvider = {
    mechanisms: ['PLAIN'],
    async authenticate(): Promise<SaslResult> {
      await gate;
      return success;
    },
  };

  const h = createHarness({ sasl: slow });
  const client = h.connect('c1');

  client.send('CAP LS 302');
  client.send('CAP REQ :sasl');
  client.send('NICK alice');
  client.send('USER alice 0 * :Alice');
  client.send('AUTHENTICATE PLAIN');

  // Sent without awaiting, exactly as a pipelining client would.
  const authenticated = client.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'hunter2')}`);
  const ended = client.send('CAP END');

  assert.ok(!client.saw(' 001 '), 'registration is still held while auth is pending');

  release!();
  await authenticated;
  await ended;

  const welcomeIndex = client.lines.findIndex((line) => line.includes(' 001 '));
  const successIndex = client.lines.findIndex((line) => line.includes(' 903 '));

  assert.ok(successIndex !== -1 && welcomeIndex !== -1, 'both arrived');
  assert.ok(successIndex < welcomeIndex, 'SASL completed before the welcome burst');
  assert.equal(h.server.network.findUser('alice')!.account, 'AliceAcct');
});

test('logging in fires account-notify to capable channel peers', async () => {
  const h = createHarness({ sasl: new StubProvider(success) });

  const watcher = h.register('watcher', { caps: ['account-notify'] });
  watcher.send('JOIN #test');
  const plain = h.register('plain');
  plain.send('JOIN #test');

  // Registering first, then authenticating, is the path services use.
  const alice = h.register('alice');
  alice.send('JOIN #test');
  watcher.reset();
  plain.reset();

  await alice.send('AUTHENTICATE PLAIN');
  await alice.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'hunter2')}`);

  assert.ok(watcher.saw('ACCOUNT AliceAcct'));
  assert.equal(plain.of('ACCOUNT').length, 0, 'clients without the cap are not told');
});

test('an authenticated user shows their account in WHOIS', async () => {
  const h = createHarness({ sasl: new StubProvider(success) });
  const alice = h.register('alice');
  await alice.send('AUTHENTICATE PLAIN');
  await alice.send(`AUTHENTICATE ${plainPayload('AliceAcct', 'hunter2')}`);

  const bob = h.register('bob');
  bob.reset();
  bob.send('WHOIS alice');
  assert.ok(bob.saw(' 330 bob alice AliceAcct :is logged in as'));
});

test('a host supplied by cservice cloaks the user on login', () => {
  const cloaked: SaslResult = {
    ok: true,
    identity: { account: 'AliceAcct', accountId: 42, host: 'AliceAcct.users.test' },
  };
  const h = createHarness({ sasl: new StubProvider(cloaked) });

  const watcher = h.register('watcher', { caps: ['chghost'] });
  watcher.send('JOIN #cloak');
  const alice = h.register('alice');
  alice.send('JOIN #cloak');
  watcher.reset();

  return (async () => {
    await alice.send('AUTHENTICATE PLAIN');
    await alice.send(
      `AUTHENTICATE ${Buffer.from('\0AliceAcct\0hunter2', 'utf8').toString('base64')}`,
    );

    const user = h.server.network.findUser('alice')!;
    assert.equal(user.host, 'AliceAcct.users.test');
    assert.equal(user.realHost, '127.0.0.1', 'the real host is retained');
    assert.ok(user.modes.has('h'), 'cloaking is +h, not +x');
    assert.ok(!user.modes.has('x'), 'no self-service +x is involved');
    assert.ok(watcher.saw('CHGHOST ~alice AliceAcct.users.test'));
  })();
});

test('no host from cservice means no cloak', () => {
  const h = createHarness({ sasl: new StubProvider(success) });
  const alice = h.register('alice');

  return (async () => {
    await alice.send('AUTHENTICATE PLAIN');
    await alice.send(
      `AUTHENTICATE ${Buffer.from('\0AliceAcct\0hunter2', 'utf8').toString('base64')}`,
    );

    const user = h.server.network.findUser('alice')!;
    assert.equal(user.host, '127.0.0.1');
    assert.ok(!user.modes.has('h'));
  })();
});

// -------------------------------------------------------- cservice specifics

test('PLAIN payloads parse into their three fields', () => {
  assert.deepEqual(parsePlain('\0alice\0secret'), { authzid: '', authcid: 'alice', password: 'secret' });
  assert.deepEqual(parsePlain('alice\0alice\0secret'), {
    authzid: 'alice',
    authcid: 'alice',
    password: 'secret',
  });
  assert.equal(parsePlain('alice\0secret'), undefined, 'two fields is malformed');
  assert.equal(parsePlain('\0alice\0'), undefined, 'an empty password is rejected');
});

test('a trailing TOTP or backup code is split off as a candidate', () => {
  assert.deepEqual(splitOtp('hunter2123456'), { base: 'hunter2', otp: '123456' });
  assert.deepEqual(splitOtp('hunter2abcde-12345'), { base: 'hunter2', otp: 'abcde-12345' });
  assert.deepEqual(splitOtp('hunter2'), { base: 'hunter2', otp: undefined });
});

test('the cloak template fills in the account name', async () => {
  // cservice-api has no host claim today, so the template is the route that
  // actually works against a live instance.
  const provider = new CserviceSaslProvider(
    cserviceConfig({ cloakTemplate: '{account}.users.undernet.org' }),
    stubFetch({ access_token: await signedJwt({ username: 'AliceAcct', user_id: 7 }) }),
  );

  const result = await provider.authenticate('PLAIN', '\0AliceAcct\0hunter2', {
    secure: false,
    ip: '127.0.0.1',
  });

  assert.ok(result.ok);
  assert.equal(result.identity.host, 'AliceAcct.users.undernet.org');
});

test('a host claim from cservice beats the local template', async () => {
  const provider = new CserviceSaslProvider(
    cserviceConfig({ cloakTemplate: '{account}.users.undernet.org' }),
    stubFetch({ access_token: await signedJwt({ username: 'AliceAcct', host: 'staff.undernet.org' }) }),
  );

  const result = await provider.authenticate('PLAIN', '\0AliceAcct\0hunter2', {
    secure: false,
    ip: '127.0.0.1',
  });

  assert.ok(result.ok);
  assert.equal(result.identity.host, 'staff.undernet.org');
});

test('no template and no claim leaves the host alone', async () => {
  const provider = new CserviceSaslProvider(
    cserviceConfig({}),
    stubFetch({ access_token: await signedJwt({ username: 'AliceAcct' }) }),
  );

  const result = await provider.authenticate('PLAIN', '\0AliceAcct\0hunter2', {
    secure: false,
    ip: '127.0.0.1',
  });

  assert.ok(result.ok);
  assert.equal(result.identity.host, undefined);
});

test('a password that is only digits is not mistaken for a bare OTP', () => {
  // The regex requires at least one character before the six digits, so a
  // six-digit password is left whole rather than split into an empty password.
  assert.deepEqual(splitOtp('123456'), { base: '123456', otp: undefined });
});
