import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CaseMap, equalNames, fold, isValidChannel, isValidNick } from '../src/core/casemap.ts';
import {
  MAX_CLIENT_NUMERIC,
  NumnickAllocator,
  clientNumnick,
  decodeNumeric,
  encodeNumeric,
  isValidNumnick,
  serverNumeric,
  splitNumnick,
} from '../src/core/numnick.ts';
import {
  formatModeChanges,
  matchesMask,
  normalizeMask,
  parseChannelModes,
  parseUserModes,
} from '../src/core/modes.ts';
import { buildIsupportTokens, chunkIsupport } from '../src/core/isupport.ts';
import { configSchema } from '../src/config/schema.ts';

// ------------------------------------------------------------- casemapping

test('rfc1459 folds the national characters, not just ASCII', () => {
  assert.equal(fold('ABC'), 'abc');
  assert.equal(fold('[]\\~'), '{}|^');
  assert.equal(fold('Nick[Away]'), 'nick{away}');
});

test('names differing only by rfc1459 case are equal', () => {
  assert.ok(equalNames('#Foo[bar]', '#foo{BAR}'));
  assert.ok(equalNames('user\\name', 'USER|NAME'));
  assert.ok(!equalNames('alice', 'bob'));
});

test('CaseMap looks up case-insensitively but preserves the original casing', () => {
  const map = new CaseMap<number>();
  map.set('#Foo[Bar]', 1);

  assert.equal(map.get('#foo{bar}'), 1);
  assert.ok(map.has('#FOO{BAR}'));
  assert.equal(map.displayName('#foo{bar}'), '#Foo[Bar]');

  // Re-setting under different casing keeps the name it was first created with.
  map.set('#FOO{BAR}', 2);
  assert.equal(map.displayName('#foo[bar]'), '#Foo[Bar]');
  assert.equal(map.get('#Foo[Bar]'), 2);
  assert.equal(map.size, 1);
});

test('nick validation follows ircu2 rules', () => {
  assert.ok(isValidNick('alice', 15));
  assert.ok(isValidNick('[]\\`_^{|}', 15));
  assert.ok(isValidNick('a-1', 15));
  assert.ok(!isValidNick('1abc', 15), 'may not start with a digit');
  assert.ok(!isValidNick('-abc', 15), 'may not start with a hyphen');
  assert.ok(!isValidNick('', 15));
  assert.ok(!isValidNick('toolongnickname', 5));
  assert.ok(!isValidNick('has space', 15));
});

test('channel validation rejects separators', () => {
  assert.ok(isValidChannel('#chan', 200));
  assert.ok(isValidChannel('&local', 200));
  assert.ok(!isValidChannel('chan', 200), 'needs a channel prefix');
  assert.ok(!isValidChannel('#a,b', 200));
  assert.ok(!isValidChannel('#a b', 200));
});

// ----------------------------------------------------------------- numnicks

test('P10 numerics encode and decode across the full range', () => {
  assert.equal(encodeNumeric(0, 2), 'AA');
  assert.equal(encodeNumeric(4095, 2), ']]');
  assert.equal(decodeNumeric('AA'), 0);
  assert.equal(decodeNumeric(']]'), 4095);

  for (const value of [0, 1, 63, 64, 4095, 262143]) {
    assert.equal(decodeNumeric(encodeNumeric(value, 3)), value);
  }
});

test('numnicks split into server and client halves', () => {
  const numnick = clientNumnick('AB', 0);
  assert.equal(numnick, 'ABAAA');
  assert.deepEqual(splitNumnick(numnick), { server: 'AB', client: 'AAA' });
  assert.equal(serverNumeric(1), 'AB');
});

test('numnick validation accepts server and client forms only', () => {
  assert.ok(isValidNumnick('AB'));
  assert.ok(isValidNumnick('ABAAA'));
  assert.ok(!isValidNumnick('ABC'), 'three characters is neither form');
  assert.ok(!isValidNumnick('A!'), 'not in the P10 alphabet');
});

test('encoding rejects values that do not fit', () => {
  assert.throws(() => encodeNumeric(4096, 2));
  assert.throws(() => encodeNumeric(-1, 2));
});

test('the allocator hands out distinct numnicks and reuses released slots last', () => {
  const allocator = new NumnickAllocator('AB');
  const first = allocator.allocate();
  const second = allocator.allocate();

  assert.notEqual(first, second);
  assert.equal(allocator.allocated, 2);

  // A released slot is not immediately reissued: fresh numbers come first, so
  // messages in flight to a departed client cannot reach its replacement.
  allocator.release(first);
  assert.notEqual(allocator.allocate(), first);
});

test('MAX_CLIENT_NUMERIC matches the 3-character width', () => {
  assert.equal(MAX_CLIENT_NUMERIC, 262143);
  assert.equal(encodeNumeric(MAX_CLIENT_NUMERIC, 3), ']]]');
});

// -------------------------------------------------------------------- modes

test('channel mode parsing classifies parameters correctly', () => {
  const result = parseChannelModes('+ovbkl-i', ['alice', 'bob', '*!*@evil.net', 'secret', '50']);

  assert.deepEqual(result.changes, [
    { adding: true, mode: 'o', param: 'alice' },
    { adding: true, mode: 'v', param: 'bob' },
    { adding: true, mode: 'b', param: '*!*@evil.net' },
    { adding: true, mode: 'k', param: 'secret' },
    { adding: true, mode: 'l', param: '50' },
    { adding: false, mode: 'i', param: undefined },
  ]);
});

test('-l takes no parameter but -k does', () => {
  const result = parseChannelModes('-lk', ['secret']);
  assert.deepEqual(result.changes, [
    { adding: false, mode: 'l', param: undefined },
    { adding: false, mode: 'k', param: 'secret' },
  ]);
});

test('a list mode with no parameter is a query, not a change', () => {
  const result = parseChannelModes('b', []);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.queries, ['b']);
});

test('unknown modes are reported separately', () => {
  const result = parseChannelModes('+iZ', []);
  assert.deepEqual(result.unknown, ['Z']);
  assert.equal(result.changes.length, 1);
});

test('the parameter limit caps parameterized changes only', () => {
  const result = parseChannelModes('+ooooooo', ['a', 'b', 'c', 'd', 'e', 'f', 'g'], undefined, 3);
  assert.equal(result.changes.length, 3);
});

test('user modes parse and reject unknown flags', () => {
  const result = parseUserModes('+iw-sZ');
  assert.deepEqual(result.changes, [
    { adding: true, mode: 'i', param: undefined },
    { adding: true, mode: 'w', param: undefined },
    { adding: false, mode: 's', param: undefined },
  ]);
  assert.deepEqual(result.unknown, ['Z']);
});

test('mode changes format back into compact runs', () => {
  const { modes, params } = formatModeChanges([
    { adding: true, mode: 'o', param: 'alice' },
    { adding: true, mode: 'v', param: 'bob' },
    { adding: false, mode: 'i', param: undefined },
    { adding: false, mode: 'k', param: 'secret' },
  ]);

  assert.equal(modes, '+ov-ik');
  assert.deepEqual(params, ['alice', 'bob', 'secret']);
});

test('mask shorthands expand the way clients expect', () => {
  assert.equal(normalizeMask('nick'), 'nick!*@*');
  assert.equal(normalizeMask('user@host'), '*!user@host');
  assert.equal(normalizeMask('nick!user'), 'nick!user@*');
  assert.equal(normalizeMask('n!u@h'), 'n!u@h');
});

test('ban masks match case-insensitively with wildcards', () => {
  const target = { nick: 'Alice', user: '~alice', host: 'host.example.org' };
  assert.ok(matchesMask('*!*@host.example.org', target));
  assert.ok(matchesMask('ALICE!*@*', target), 'rfc1459 folding applies to masks');
  assert.ok(matchesMask('a?ice!*@*', target));
  assert.ok(!matchesMask('bob!*@*', target));
});

test('$a extbans match accounts, and ~ negates', () => {
  const loggedIn = { nick: 'a', user: 'b', host: 'c', account: 'AliceAcct' };
  const anonymous = { nick: 'a', user: 'b', host: 'c', account: undefined };

  assert.ok(matchesMask('$a', loggedIn), 'bare $a matches any authenticated user');
  assert.ok(!matchesMask('$a', anonymous));
  assert.ok(matchesMask('$a:aliceacct', loggedIn), 'account names fold too');
  assert.ok(matchesMask('$a:Alice*', loggedIn));
  assert.ok(!matchesMask('$a:bob', loggedIn));

  assert.ok(matchesMask('~$a', anonymous), 'negated $a matches the unauthenticated');
  assert.ok(!matchesMask('~$a', loggedIn));
});

// ----------------------------------------------------------------- ISUPPORT

test('ISUPPORT reflects configured limits and the rfc1459 casemap', () => {
  const limits = configSchema.shape.limits.parse({ nicklen: 30, maxchannels: 40 });
  const tokens = buildIsupportTokens({ network: 'Undernet', limits });

  assert.ok(tokens.includes('CASEMAPPING=rfc1459'));
  assert.ok(tokens.includes('NETWORK=Undernet'));
  assert.ok(tokens.includes('NICKLEN=30'));
  assert.ok(tokens.includes('MAXCHANNELS=40'));
  assert.ok(tokens.includes('PREFIX=(ov)@+'));
  assert.ok(tokens.includes('EXTBAN=~,a'), 'account-extban is advertised');
});

test('ISUPPORT chunks at 13 tokens per line', () => {
  const lines = chunkIsupport(Array.from({ length: 30 }, (_, i) => `T${i}=1`));
  assert.deepEqual(lines.map((line) => line.length), [13, 13, 4]);
});
