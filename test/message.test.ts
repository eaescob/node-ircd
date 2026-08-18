import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MESSAGE_BYTES,
  byteLength,
  clampMessageBytes,
  escapeTagValue,
  message,
  parseMessage,
  serializeMessage,
  truncateToBytes,
  unescapeTagValue,
} from '../src/core/message.ts';

test('parses a plain command', () => {
  const msg = parseMessage('JOIN #chan')!;
  assert.equal(msg.command, 'JOIN');
  assert.deepEqual(msg.params, ['#chan']);
  assert.equal(msg.prefix, undefined);
  assert.equal(msg.tags.size, 0);
});

test('uppercases the command but not the parameters', () => {
  const msg = parseMessage('join #Chan')!;
  assert.equal(msg.command, 'JOIN');
  assert.deepEqual(msg.params, ['#Chan']);
});

test('parses prefix, params and trailing', () => {
  const msg = parseMessage(':nick!user@host PRIVMSG #chan :hello world')!;
  assert.equal(msg.prefix, 'nick!user@host');
  assert.deepEqual(msg.params, ['#chan', 'hello world']);
});

test('trailing parameter keeps embedded colons and spaces', () => {
  const msg = parseMessage('PRIVMSG #chan ::-) a : b')!;
  assert.deepEqual(msg.params, ['#chan', ':-) a : b']);
});

test('an empty trailing parameter is preserved', () => {
  const msg = parseMessage('PRIVMSG #chan :')!;
  assert.deepEqual(msg.params, ['#chan', '']);
});

test('parses tags with and without values', () => {
  const msg = parseMessage('@aaa=bbb;ccc;example.com/ddd=eee :nick TAGMSG #chan')!;
  assert.equal(msg.tags.get('aaa'), 'bbb');
  assert.equal(msg.tags.get('ccc'), '');
  assert.equal(msg.tags.get('example.com/ddd'), 'eee');
  assert.equal(msg.prefix, 'nick');
  assert.equal(msg.command, 'TAGMSG');
});

test('unescapes tag values per spec', () => {
  assert.equal(unescapeTagValue('a\\:b'), 'a;b');
  assert.equal(unescapeTagValue('a\\sb'), 'a b');
  assert.equal(unescapeTagValue('a\\\\b'), 'a\\b');
  assert.equal(unescapeTagValue('a\\rb'), 'a\rb');
  assert.equal(unescapeTagValue('a\\nb'), 'a\nb');
  // A lone trailing backslash is dropped.
  assert.equal(unescapeTagValue('ab\\'), 'ab');
  // An unrecognized escape yields the character itself.
  assert.equal(unescapeTagValue('a\\qb'), 'aqb');
});

test('tag escaping round-trips', () => {
  const raw = 'has ;semi \\slash\r\nnewline';
  assert.equal(unescapeTagValue(escapeTagValue(raw)), raw);
});

test('returns undefined for blank and prefix-only lines', () => {
  assert.equal(parseMessage(''), undefined);
  assert.equal(parseMessage('   '), undefined);
  assert.equal(parseMessage(':nick'), undefined);
  assert.equal(parseMessage('@tag=1'), undefined);
});

test('strips embedded CR and LF so nothing can be injected', () => {
  const msg = parseMessage('PRIVMSG #chan :evil\r\nQUIT')!;
  assert.deepEqual(msg.params, ['#chan', 'evilQUIT']);
});

test('serialize round-trips through parse', () => {
  const original = message('PRIVMSG', ['#chan', 'hello world'], { prefix: 'nick!user@host' });
  original.tags.set('msgid', 'abc');
  const reparsed = parseMessage(serializeMessage(original))!;

  assert.equal(reparsed.prefix, original.prefix);
  assert.equal(reparsed.command, original.command);
  assert.deepEqual(reparsed.params, original.params);
  assert.equal(reparsed.tags.get('msgid'), 'abc');
});

test('only the last parameter may be trailing, and only when it needs to be', () => {
  assert.equal(serializeMessage(message('JOIN', ['#chan'])), 'JOIN #chan');
  assert.equal(serializeMessage(message('PART', ['#chan', 'bye now'])), 'PART #chan :bye now');
  assert.equal(serializeMessage(message('PART', ['#chan', ''])), 'PART #chan :');
});

test('forceTrailing emits a colon even for a single-token parameter', () => {
  assert.equal(
    serializeMessage(message('353', ['nick', '=', '#chan', '@alice'], { forceTrailing: true })),
    '353 nick = #chan :@alice',
  );
});

test('clamps the message body to 512 bytes including CRLF', () => {
  const line = `PRIVMSG #chan :${'x'.repeat(1000)}`;
  const clamped = clampMessageBytes(line);
  assert.equal(byteLength(clamped), MAX_MESSAGE_BYTES - 2);
});

test('the tag section has its own budget and is not counted against the 512', () => {
  const tags = `@big=${'y'.repeat(2000)}`;
  const body = `PRIVMSG #chan :${'x'.repeat(1000)}`;
  const clamped = clampMessageBytes(`${tags} ${body}`);

  assert.ok(clamped.startsWith(tags), 'tag section survives untouched');
  const clampedBody = clamped.slice(tags.length + 1);
  assert.equal(byteLength(clampedBody), MAX_MESSAGE_BYTES - 2);
});

test('truncation never splits a UTF-8 sequence', () => {
  // Every character is 4 bytes, so a 10-byte cut lands mid-character.
  const text = '𝓪'.repeat(10);
  const truncated = truncateToBytes(text, 10);

  assert.ok(byteLength(truncated) <= 10);
  assert.equal(truncated, '𝓪𝓪');
  assert.ok(!truncated.includes('\uFFFD'), 'no replacement characters');
});

test('byte limits are measured in bytes, not characters', () => {
  // 300 three-byte characters is 900 bytes, well past the limit.
  const line = `PRIVMSG #chan :${'あ'.repeat(300)}`;
  assert.ok(byteLength(clampMessageBytes(line)) <= MAX_MESSAGE_BYTES - 2);
});
