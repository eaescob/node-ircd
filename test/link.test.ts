import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkHarness } from './linkharness.ts';
import { applyAccount, applyChghost, clearChghost } from '../src/core/events.ts';
import { killUser, resolveNickCollision } from '../src/core/link/collision.ts';
import {
  decodeIp,
  encodeIp,
  formatBurstMembers,
  parseBurstMembers,
  parseP10,
  serializeP10,
} from '../src/core/link/protocol.ts';

// ------------------------------------------------------------- P10 codec

test('parses a sourced P10 line', () => {
  const msg = parseP10('ABAAA P #chan :hello world')!;
  assert.equal(msg.source, 'ABAAA');
  assert.equal(msg.token, 'P');
  assert.deepEqual(msg.params, ['#chan', 'hello world']);
});

test('the source is case-sensitive, unlike a client command', () => {
  // AbAaA and ABAAA are different clients; uppercasing the source would merge them.
  assert.equal(parseP10('AbAaA P #chan :hi')!.source, 'AbAaA');
});

test('handshake lines have no source', () => {
  const pass = parseP10('PASS :secret', false)!;
  assert.equal(pass.source, undefined);
  assert.equal(pass.token, 'PASS');

  // Even on an established link, PASS/SERVER/ERROR are recognised as sourceless.
  const error = parseP10('ERROR :Bad password')!;
  assert.equal(error.source, undefined);
  assert.equal(error.token, 'ERROR');
});

test('two-character tokens are not mistaken for a source', () => {
  const eb = parseP10('AB EB')!;
  assert.equal(eb.source, 'AB');
  assert.equal(eb.token, 'EB');
});

test('P10 round-trips through serialize', () => {
  const line = 'AB B #chan 1700000000 +tnk key AAAAA:o,AAAAB :%*!*@bad.net';
  const msg = parseP10(line)!;
  assert.equal(serializeP10(msg), line);
});

test('IPv4 encodes to the 6-digit P10 form', () => {
  // From the P10 documentation: DAqAoB is 192.168.10.1.
  assert.equal(encodeIp('192.168.10.1'), 'DAqAoB');
  assert.equal(decodeIp('DAqAoB'), '192.168.10.1');
  assert.equal(decodeIp(encodeIp('10.0.0.1')), '10.0.0.1');
  assert.equal(decodeIp(encodeIp('255.255.255.255')), '255.255.255.255');
});

test('IPv6 uses the documented group encoding, not a made-up one', () => {
  // Straight from the Nefarious P10 documentation: 1:2::3 -> AABAAC_AAD.
  assert.equal(encodeIp('1:2::3'), 'AABAAC_AAD');
  assert.equal(decodeIp('AABAAC_AAD'), '1:2:0:0:0:0:0:3');

  assert.equal(decodeIp(encodeIp('2001:db8::1')), '2001:db8:0:0:0:0:0:1');
  assert.equal(decodeIp(encodeIp('::1')), '0:0:0:0:0:0:0:1');
});

test('an IPv6 address becomes AAAAAA for a peer without the 6 flag', () => {
  // The spec requires substituting the unknown-IPv4 placeholder rather than
  // sending a form the peer cannot parse.
  assert.equal(encodeIp('2001:db8::1', false), 'AAAAAA');
  assert.equal(encodeIp('192.168.10.1', false), 'DAqAoB', 'IPv4 is unaffected');
});

test('burst member modes apply to every following member until changed', () => {
  // The classic desync: reading AAAAA:o,AAAAB as "only the first is an op".
  const members = parseBurstMembers('AAAAA:o,AAAAB,AAAAC:,AAAAD');
  assert.deepEqual(members, [
    { numnick: 'AAAAA', modes: 'o' },
    { numnick: 'AAAAB', modes: 'o' },
    { numnick: 'AAAAC', modes: '' },
    { numnick: 'AAAAD', modes: '' },
  ]);
});

test('burst member lists round-trip, including a reset to no modes', () => {
  const members = [
    { numnick: 'AAAAA', modes: 'ov' },
    { numnick: 'AAAAB', modes: 'ov' },
    { numnick: 'AAAAC', modes: '' },
  ];
  const formatted = formatBurstMembers(members);
  assert.equal(formatted, 'AAAAA:ov,AAAAB,AAAAC:');
  assert.deepEqual(parseBurstMembers(formatted), members);
});

// ------------------------------------------------------------- link setup

test('two servers complete the handshake and know about each other', () => {
  const h = createLinkHarness();
  h.link();

  assert.equal(h.a.session!.stage, 'linked');
  assert.equal(h.b.session!.stage, 'linked');
  assert.ok(h.a.server.network.servers.has('AB'), 'A knows B');
  assert.ok(h.b.server.network.servers.has('AA'), 'B knows A');
});

test('a bad password is refused', () => {
  const h = createLinkHarness();
  // Corrupt B's view of the shared secret.
  h.b.server.config.links[0]!.secret = 'wrong'.repeat(10);
  h.link();

  assert.notEqual(h.a.session!.stage, 'linked');
  assert.ok(h.a.session!.transport.closed || h.b.session!.transport.closed);
});

test('burst carries users and channels in both directions', () => {
  const h = createLinkHarness();

  const alice = h.a.register('alice');
  alice.send('JOIN #shared');
  alice.send('TOPIC #shared :from A');
  alice.send('MODE #shared +m');

  const bob = h.b.register('bob');
  bob.send('JOIN #other');

  h.link();

  // A learns about bob and #other.
  assert.ok(h.a.server.network.findUser('bob'), 'A knows bob');
  assert.ok(h.a.server.network.findChannel('#other'), 'A knows #other');

  // B learns about alice, #shared, its topic, its modes and her op status.
  const remoteAlice = h.b.server.network.findUser('alice');
  assert.ok(remoteAlice, 'B knows alice');
  assert.equal(remoteAlice!.isLocal, false);
  assert.equal(remoteAlice!.serverNumeric, 'AA');
  assert.equal(remoteAlice!.realname, 'alice Tester');

  const shared = h.b.server.network.findChannel('#shared')!;
  assert.equal(shared.topic?.text, 'from A');
  assert.ok(shared.modes.has('m'), 'channel modes bursted');
  assert.ok(shared.isOp(remoteAlice!), 'op status survived the burst');
});

test('a user who registers after linking is announced to the peer', () => {
  const h = createLinkHarness();
  h.link();

  h.a.register('carol');
  const remote = h.b.server.network.findUser('carol');
  assert.ok(remote, 'B learned about carol');
  assert.equal(remote!.isLocal, false);
});

// -------------------------------------------------------- cross-server flow

test('users on different servers share a channel and see each other join', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');

  const bob = h.b.register('bob');
  alice.reset();
  bob.send('JOIN #cross');

  assert.ok(alice.saw('bob') && alice.saw('JOIN #cross'), 'alice saw the remote join');

  const channelOnA = h.a.server.network.findChannel('#cross')!;
  assert.equal(channelOnA.size, 2);
});

test('a channel message crosses the link exactly once', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('PRIVMSG #cross :hello from A');

  const received = bob.of('PRIVMSG');
  assert.equal(received.length, 1, 'delivered once, not duplicated by the relay');
  assert.ok(received[0]!.includes(':alice!~alice@127.0.0.1 PRIVMSG #cross :hello from A'));
});

test('the sender does not receive their own relayed message back', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  alice.reset();
  alice.send('PRIVMSG #cross :echo check');
  assert.equal(alice.of('PRIVMSG').length, 0);
});

test('a private message is routed to the remote user', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  const bob = h.b.register('bob');

  bob.reset();
  alice.send('PRIVMSG bob :direct');
  assert.ok(bob.saw('PRIVMSG bob :direct'));
});

test('ops granted on one server take effect on the other', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('MODE #cross +o bob');

  // The nick is what the far side's clients see, even though the wire carried a numnick.
  assert.ok(bob.saw('MODE #cross +o bob'));
  assert.ok(h.b.server.network.findChannel('#cross')!.isOp(h.b.server.network.findUser('bob')!));
});

test('a topic set remotely reaches local clients', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('TOPIC #cross :set from A');

  assert.ok(bob.saw('TOPIC #cross :set from A'));
  assert.equal(h.b.server.network.findChannel('#cross')!.topic?.text, 'set from A');
});

test('a nick change propagates', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('NICK alice2');

  assert.ok(bob.saw('NICK alice2'));
  assert.ok(h.b.server.network.findUser('alice2'));
  assert.ok(!h.b.server.network.findUser('alice'));
});

test('a remote KICK removes the user locally', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('KICK #cross bob :out you go');

  assert.ok(bob.saw('KICK #cross bob :out you go'));
  // Not reaped: alice is a (remote) member of #cross on B as well.
  const onB = h.b.server.network.findChannel('#cross')!;
  assert.ok(!onB.has(h.b.server.network.findUser('bob')!), 'bob left the channel on B');
  assert.equal(onB.size, 1);
});

test('a QUIT propagates and is seen once', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('QUIT :heading out');

  assert.equal(bob.of('QUIT').length, 1);
  assert.ok(bob.saw('QUIT :Quit: heading out'));
  assert.equal(h.b.server.network.findUser('alice'), undefined);
});

test('AWAY propagates to away-notify clients on the far side', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob', { caps: ['away-notify'] });
  bob.send('JOIN #cross');

  bob.reset();
  alice.send('AWAY :lunch');
  assert.ok(bob.saw('AWAY :lunch'));
  assert.equal(h.b.server.network.findUser('alice')!.awayMessage, 'lunch');
});

test('WHOIS on a remote user works and omits idle time', () => {
  const h = createLinkHarness();
  h.link();

  h.a.register('alice');
  const bob = h.b.register('bob');
  bob.reset();
  bob.send('WHOIS alice');

  assert.ok(bob.saw(' 311 bob alice ~alice'));
  assert.ok(bob.saw(' 312 bob alice irc.a.test'), 'reports her real server');
  assert.equal(bob.of('317').length, 0, 'idle time is only meaningful locally');
});

// ------------------------------------------------------------------ netsplit

test('losing the link removes every user behind it', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cross');
  const bob = h.b.register('bob');
  bob.send('JOIN #cross');

  assert.ok(h.b.server.network.findUser('alice'));
  bob.reset();

  h.split('Connection reset');

  assert.equal(h.b.server.network.findUser('alice'), undefined, 'alice is gone from B');
  assert.equal(h.a.server.network.findUser('bob'), undefined, 'bob is gone from A');
  assert.ok(bob.saw('QUIT'), 'local clients see the split as a QUIT');
  assert.equal(h.b.server.network.servers.has('AA'), false, 'the server record is dropped too');

  // Local users are untouched.
  assert.ok(h.b.server.network.findUser('bob'));
  assert.ok(h.b.server.network.findChannel('#cross')!.has(h.b.server.network.findUser('bob')!));
});

test('a split does not disturb channels with no remote members', () => {
  const h = createLinkHarness();
  h.link();

  const bob = h.b.register('bob');
  bob.send('JOIN #localonly');
  h.a.register('alice');

  h.split();

  assert.ok(h.b.server.network.findChannel('#localonly'));
  assert.ok(h.b.server.network.findChannel('#localonly')!.has(h.b.server.network.findUser('bob')!));
});

// ------------------------------------------------------------------ TAGMSG

test('TAGMSG crosses a link with its client-only tags intact', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  const bob = h.b.register('bob', { caps: ['message-tags'] });
  bob.send('JOIN #tags');

  bob.reset();
  alice.send('@+draft/typing=active TAGMSG #tags');

  const received = bob.of('TAGMSG');
  assert.equal(received.length, 1, 'delivered once');
  assert.ok(received[0]!.includes('+draft/typing=active'));
  assert.ok(received[0]!.includes(':alice!~alice@127.0.0.1 TAGMSG #tags'));
});

test('a remote TAGMSG still respects the message-tags requirement', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  const plain = h.b.register('plain');
  plain.send('JOIN #tags');

  plain.reset();
  alice.send('@+x=1 TAGMSG #tags');
  assert.equal(plain.of('TAGMSG').length, 0);
});

test('a direct TAGMSG is routed to the remote user', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  const bob = h.b.register('bob', { caps: ['message-tags'] });

  bob.reset();
  alice.send('@+x=1 TAGMSG bob');

  assert.equal(bob.of('TAGMSG').length, 1);
  assert.ok(bob.of('TAGMSG')[0]!.includes('+x=1'));
});

test('TAGMSG is sent even to a peer without our extension flag', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  const bob = h.b.register('bob', { caps: ['message-tags'] });
  bob.send('JOIN #tags');

  // `TM` is ircu2's own TOK_TAGMSG, so unlike SETNAME it is not an extension
  // and must reach a stock peer.
  h.a.session!.peer!.flags.delete('n');
  bob.reset();
  alice.send('@+x=1 TAGMSG #tags');

  assert.ok(h.a.linkSent().some((line) => / TM /.test(line)), 'TM was sent');
  assert.equal(bob.of('TAGMSG').length, 1);

  // SETNAME has no ircu2 token, so it is still withheld from the same peer.
  bob.reset();
  alice.send('SETNAME :Renamed');
  assert.ok(!h.a.linkSent().some((line) => / RN /.test(line)), 'RN was withheld');
});

test('tags ride the line prefix, matching ircu2', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  h.b.register('bob', { caps: ['message-tags'] }).send('JOIN #tags');

  alice.send('@+draft/typing=active TAGMSG #tags');

  const tm = h.a.linkSent().find((line) => / TM /.test(line))!;
  // `@time=...;+draft/typing=active AAAAA TM #tags` — prefix, not a parameter.
  assert.ok(tm.startsWith('@'), 'the line carries a tag prefix');
  assert.ok(tm.includes('time='), 'server-time is federated');
  assert.ok(tm.includes('+draft/typing=active'));
  assert.ok(/ AAAAA TM #tags$/.test(tm), 'and the body is a plain P10 line');
});

test('a relayed message keeps the origin timestamp instead of being restamped', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags', 'server-time'] });
  alice.send('JOIN #t');
  const bob = h.b.register('bob', { caps: ['message-tags', 'server-time'] });
  bob.send('JOIN #t');
  bob.reset();

  // A message that left A an hour ago must not appear to have been sent now.
  const origin = '2020-01-01T00:00:00.000Z';
  h.b.server.links!.handleLine(
    h.b.session!,
    `@time=${origin} ${h.b.server.network.findUser('alice')!.numnick} P #t :from the past`,
  );

  const received = bob.of('PRIVMSG')[0]!;
  assert.ok(received.includes(`time=${origin}`), 'the origin timestamp survived');
});

test('client-only tags now cross a link on PRIVMSG', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #t');
  const bob = h.b.register('bob', { caps: ['message-tags'] });
  bob.send('JOIN #t');
  bob.reset();

  alice.send('@+draft/reply=42 PRIVMSG #t :threaded');

  const received = bob.of('PRIVMSG')[0]!;
  assert.ok(received.includes('+draft/reply=42'), 'the reply tag survived the hop');
});

test('a tagged line from an ircu2 peer is understood, not dropped', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  const numnick = h.b.server.network.findUser('alice')!.numnick;

  // Exactly the shape ircu2 sends since PR #88. Before tag parsing existed,
  // this whole line was silently discarded.
  h.b.server.links!.handleLine(h.b.session!, `@msgid=compat1 AA AC ${numnick} TagAcct`);

  assert.equal(h.b.server.network.findUser('alice')!.account, 'TagAcct');
  void alice;
});

test('link and state tokens are not stamped with a time tag', () => {
  const h = createLinkHarness();
  h.link();

  // Burst and handshake traffic carries no @time=; a timestamp is meaningless
  // on them and ircu2 omits it, notably because services parse P10 positionally.
  for (const line of h.a.linkSent()) {
    const token = line.startsWith('@') ? line.split(' ')[1] : line.split(' ')[0];
    if (token === 'PASS' || token === 'SERVER') {
      assert.ok(!line.startsWith('@'), `handshake line was tagged: ${line}`);
    }
  }

  const burstLines = h.a.linkSent().filter((line) => / (B|EB|EA) /.test(line) || / EB$/.test(line));
  for (const line of burstLines) {
    assert.ok(!line.startsWith('@'), `burst line was tagged: ${line}`);
  }
});

// ---------------------------------------------------------- link keepalive

test('an idle link is pinged, and traffic answers it', () => {
  const h = createLinkHarness();
  h.link();

  h.advance(61_000);
  h.a.server.tick();

  const pings = h.a.linkSent().filter((line) => / G /.test(line));
  assert.equal(pings.length, 1, 'one PING after the idle threshold');
  assert.equal(pings[0], 'AA G AA');

  // `AB Z AB AA`: the PONG's second parameter echoes the PING's first, which is
  // how an originator matches a reply to the ping it sent.
  assert.ok(h.b.linkSent().some((line) => line === 'AB Z AB AA'), 'peer replied correctly');

  // Delivery through the harness pipe is synchronous, so the reply has already
  // landed by the time tick() returns.
  assert.ok(!h.a.session!.awaitingPong, 'the PONG cleared the outstanding ping');

  // Still healthy well past the timeout.
  h.advance(61_000);
  h.a.server.tick();
  assert.equal(h.a.session!.stage, 'linked');
});

test('a half-open link is detected and becomes a netsplit', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #keep');
  const bob = h.b.register('bob');
  bob.send('JOIN #keep');
  assert.ok(h.b.server.network.findUser('alice'), 'B knows alice before the stall');

  // Nothing is closed — to both ends the connection still looks open.
  h.stall();
  bob.reset();

  h.advance(61_000);
  h.b.server.tick(); // sends a PING that goes nowhere
  assert.ok(h.b.session!.awaitingPong);
  assert.equal(h.b.session!.stage, 'linked', 'not yet declared dead');

  h.advance(61_000);
  h.b.server.tick(); // no PONG arrived within the timeout

  assert.ok(h.b.session!.detached, 'the link was torn down');
  assert.equal(h.b.server.network.findUser('alice'), undefined, 'remote users removed');
  assert.equal(h.b.server.network.servers.has('AA'), false);
  assert.ok(bob.saw('QUIT'), 'local clients saw the split');
  assert.ok(h.b.server.network.findUser('bob'), 'local users untouched');
});

test('any inbound traffic counts as liveness, not just a PONG', () => {
  const h = createLinkHarness();
  h.link();

  // Simulate a PING that has gone out and not yet been answered.
  h.b.session!.awaitingPong = true;
  h.b.session!.lastPingSent = h.b.server.now();

  // A user registering on A puts an unrelated line on the link. A peer that is
  // clearly alive should not be dropped just because one PONG went missing.
  h.a.register('carol');
  assert.ok(!h.b.session!.awaitingPong, 'ordinary traffic cleared the outstanding ping');

  h.advance(61_000);
  h.b.server.tick();
  assert.ok(!h.b.session!.detached, 'link survived');
});

test('a peer that connects and never handshakes is dropped', () => {
  const h = createLinkHarness();
  // attach without beginHandshake: the socket is open but nothing is said.
  const session = h.b.server.links!.attach(
    { id: 'idle', description: 'idle peer', send: () => {}, close: () => {}, closed: false },
    'inbound',
  );

  assert.equal(session.stage, 'handshake');
  h.advance(61_000);
  h.b.server.tick();

  assert.ok(session.detached, 'the half-open handshake was reaped');
});

test('teardown is idempotent, so error-then-close does not split twice', () => {
  const h = createLinkHarness();
  h.link();
  h.a.register('alice');

  const bob = h.b.register('bob');
  bob.send('JOIN #once');

  h.stall();
  const session = h.b.session!;

  h.b.server.links!.detach(session, 'Link error');
  const afterFirst = h.b.server.network.servers.size;
  h.b.server.links!.detach(session, 'Link closed');

  assert.equal(h.b.server.network.servers.size, afterFirst, 'second teardown changed nothing');
});

// -------------------------------------------------------- nick collisions

test('the P10 collision rules, including the asymmetric same-host case', () => {
  const older = { ts: 1000, username: '~a', host: 'a.test' };
  const newer = { ts: 2000, username: '~b', host: 'b.test' };

  // Different user@host: the newer claim loses.
  assert.equal(resolveNickCollision(older, newer), 'kill-incoming');
  assert.equal(resolveNickCollision(newer, older), 'kill-existing');

  // Equal timestamps: no basis to choose, so both go.
  assert.equal(
    resolveNickCollision({ ts: 1000, username: '~a', host: 'a.test' }, { ts: 1000, username: '~b', host: 'b.test' }),
    'kill-both',
  );

  // Same user@host is the reconnect case and inverts: the *older* entry is the
  // stale ghost, so it is the one killed.
  const ghost = { ts: 1000, username: '~a', host: 'a.test' };
  const reconnect = { ts: 2000, username: '~a', host: 'a.test' };
  assert.equal(resolveNickCollision(ghost, reconnect), 'kill-existing');
  assert.equal(resolveNickCollision(reconnect, ghost), 'kill-incoming');

  // user@host comparison is case-insensitive.
  assert.equal(
    resolveNickCollision({ ts: 1000, username: '~A', host: 'A.test' }, { ts: 2000, username: '~a', host: 'a.test' }),
    'kill-existing',
  );
});

test('with different user@host, the older nick survives and the younger is killed', () => {
  const h = createLinkHarness();

  // B's alice connects first, so she has the older nick timestamp.
  h.b.register('alice');
  const winner = h.b.server.network.findUser('alice')!.numnick;
  h.b.server.network.findUser('alice')!.host = 'b.example';

  h.advance(60_000);
  const aliceA = h.a.register('alice');
  aliceA.send('JOIN #fight');
  h.a.server.network.findUser('alice')!.host = 'a.example';

  h.link();

  // Exactly one alice remains, and it is B's.
  assert.equal(h.a.server.network.findUser('alice')?.numnick, winner);
  assert.equal(h.b.server.network.findUser('alice')?.numnick, winner);

  // The loser is gone from both sides, not merely displaced in the nick index.
  assert.equal(h.a.server.network.byNumnick.size, 1);
  assert.equal(h.b.server.network.byNumnick.size, 1);

  assert.ok(aliceA.saw('ERROR :Closing Link'), 'the losing client was disconnected');
  assert.ok(aliceA.saw('Nick collision'));
});

test('with the same user@host, the newer connection survives and the ghost is killed', () => {
  const h = createLinkHarness();

  // Same ident and host on both sides: this is one person reconnecting after a
  // split, so the rule inverts and the *older* entry is the stale ghost.
  h.b.register('alice');
  const ghost = h.b.server.network.findUser('alice')!.numnick;

  h.advance(60_000);
  const aliceA = h.a.register('alice');
  const survivor = h.a.server.network.findUser('alice')!.numnick;

  h.link();

  assert.notEqual(ghost, survivor);
  assert.equal(h.a.server.network.findUser('alice')?.numnick, survivor);
  assert.equal(h.b.server.network.findUser('alice')?.numnick, survivor);
  assert.equal(h.a.server.network.byNumnick.size, 1);
  assert.ok(!aliceA.saw('ERROR :Closing Link'), 'the newer connection was kept');
});

test('equal nick timestamps kill both users', () => {
  const h = createLinkHarness();

  // Registered at the same instant on the frozen clock.
  const aliceA = h.a.register('alice');
  const aliceB = h.b.register('alice');

  h.link();

  assert.equal(h.a.server.network.findUser('alice'), undefined);
  assert.equal(h.b.server.network.findUser('alice'), undefined);
  assert.ok(aliceA.saw('ERROR :Closing Link'));
  assert.ok(aliceB.saw('ERROR :Closing Link'));
});

test('a losing local user is removed from channels, not left as a ghost', () => {
  const h = createLinkHarness();

  h.b.register('alice');
  h.b.server.network.findUser('alice')!.host = 'b.example';
  h.advance(60_000);

  const aliceA = h.a.register('alice');
  aliceA.send('JOIN #ghost');
  h.a.server.network.findUser('alice')!.host = 'a.example';
  const carol = h.a.register('carol');
  carol.send('JOIN #ghost');

  h.link();

  // A's alice lost. #ghost must no longer contain her — the bug this whole
  // mechanism exists to prevent is a user who is gone from the nick index but
  // still sitting in channels.
  const channel = h.a.server.network.findChannel('#ghost')!;
  assert.equal(channel.size, 1, 'only carol is left');
  assert.equal([...channel.members.keys()][0]!.nick, 'carol');
});

test('a local nick change into a taken nick is refused before it ever reaches a link', () => {
  const h = createLinkHarness();
  h.link();

  h.a.register('carol');
  const bob = h.b.register('bob');
  bob.reset();

  bob.send('NICK carol');

  // The remote user is already in B's nick index, so this is an ordinary 433 —
  // collision resolution is for races and rejoins after a split, not this.
  assert.ok(bob.saw(' 433 '), 'ERR_NICKNAMEINUSE');
  assert.ok(h.b.server.network.findUser('bob'), 'bob is untouched');
});

test('a remote rename that races into a taken nick is resolved by timestamp', () => {
  const h = createLinkHarness();

  const carol = h.a.register('carol');
  h.advance(60_000);
  const bob = h.b.register('bob');
  h.link();

  const bobNumnick = h.b.server.network.findUser('bob')!.numnick;
  const bobTs = Math.floor(h.b.server.network.findUser('bob')!.nickTs / 1000);

  // Injected directly: this is what a peer that raced us across a healing split
  // would send. A normal client NICK would have been refused locally with 433.
  h.a.server.links!.handleLine(h.a.session!, `${bobNumnick} N carol ${bobTs}`);

  // bob has the younger timestamp and a different user@host, so bob loses.
  assert.ok(h.a.server.network.findUser('carol')!.isLocal, "A's carol survived");
  assert.equal(h.a.server.network.byNumnick.get(bobNumnick), undefined, 'bob removed on A');
  assert.equal(h.b.server.network.findUser('bob'), undefined, 'and on his own server');
  assert.ok(bob.saw('ERROR :Closing Link'), 'the kill reached the losing client');
  void carol;
});

test('a KILL from a peer removes the user and is relayed with an extended path', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #k');
  const bob = h.b.register('bob');
  bob.send('JOIN #k');

  const aliceNumnick = h.a.server.network.findUser('alice')!.numnick;
  bob.reset();

  // B receives a kill for A's user.
  h.b.server.links!.handleLine(h.b.session!, `AB D ${aliceNumnick} :services.test (Spam)`);

  assert.equal(h.b.server.network.findUser('alice'), undefined, 'removed on B');
  assert.ok(bob.saw('QUIT :Killed'), 'channel peers saw the departure');
  assert.ok(bob.saw('services.test (Spam)'), 'the kill path is preserved');
});

test('a killed user generates one departure, not a KILL and a QUIT', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #k');
  const bob = h.b.register('bob');
  bob.send('JOIN #k');
  bob.reset();

  killUser(h.a.server, h.a.server.network.findUser('alice')!, 'irc.a.test (Spam)');

  assert.equal(bob.of('QUIT').length, 1, 'exactly one QUIT reached the far side');
  assert.equal(h.b.server.network.findUser('alice'), undefined);
});

// --------------------------------------------------------- chghost / setname

test('a chghost propagates as user mode +h and reaches capable clients', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cloak');
  const bob = h.b.register('bob', { caps: ['chghost'] });
  bob.send('JOIN #cloak');

  bob.reset();
  applyChghost(h.a.server, h.a.server.network.findUser('alice')!, '~alice', 'alice.users.test');

  assert.ok(bob.saw('CHGHOST ~alice alice.users.test'), 'the far side told its chghost clients');

  const remoteAlice = h.b.server.network.findUser('alice')!;
  assert.equal(remoteAlice.host, 'alice.users.test');
  assert.equal(remoteAlice.username, '~alice');
  assert.ok(remoteAlice.modes.has('h'), '+h is set on the remote copy');
});

test('clearing a cloak reverts to the real ident and host', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #cloak');
  const bob = h.b.register('bob', { caps: ['chghost'] });
  bob.send('JOIN #cloak');

  const localAlice = h.a.server.network.findUser('alice')!;
  applyChghost(h.a.server, localAlice, 'cloaked', 'cloak.test');
  bob.reset();

  clearChghost(h.a.server, localAlice);

  const remoteAlice = h.b.server.network.findUser('alice')!;
  assert.equal(remoteAlice.host, '127.0.0.1');
  assert.equal(remoteAlice.username, '~alice');
  assert.ok(!remoteAlice.modes.has('h'));
  assert.ok(bob.saw('CHGHOST ~alice 127.0.0.1'));
});

test('a cloaked user bursts with +h and its parameter', () => {
  const h = createLinkHarness();

  const alice = h.a.register('alice');
  applyChghost(h.a.server, h.a.server.network.findUser('alice')!, 'ident', 'cloak.test');
  void alice;

  h.link();

  const remote = h.b.server.network.findUser('alice')!;
  assert.equal(remote.host, 'cloak.test');
  assert.equal(remote.username, 'ident');
  assert.ok(remote.modes.has('h'));
});

test('a +h parameter is not mistaken for an account name', () => {
  const h = createLinkHarness();

  // Both +r and +h are set, so their parameters must be consumed in the
  // mandated order. Reading positionally would assign the cloak to the account.
  const alice = h.a.register('alice');
  void alice;
  const localAlice = h.a.server.network.findUser('alice')!;
  applyAccount(h.a.server, localAlice, 'AliceAcct');
  applyChghost(h.a.server, localAlice, 'ident', 'cloak.test');

  h.link();

  const remote = h.b.server.network.findUser('alice')!;
  assert.equal(remote.account, 'AliceAcct');
  assert.equal(remote.host, 'cloak.test');
});

test('setname propagates to a peer that advertised the extension flag', () => {
  const h = createLinkHarness();
  h.link();

  assert.ok(h.a.session!.supportsExtensions, 'both ends are node-ircd');

  const alice = h.a.register('alice');
  alice.send('JOIN #names');
  const bob = h.b.register('bob', { caps: ['setname'] });
  bob.send('JOIN #names');

  bob.reset();
  alice.send('SETNAME :Alice Renamed');

  assert.ok(bob.saw('SETNAME :Alice Renamed'));
  assert.equal(h.b.server.network.findUser('alice')!.realname, 'Alice Renamed');
});

test('setname is withheld from a peer that did not advertise the flag', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #names');
  const bob = h.b.register('bob', { caps: ['setname'] });
  bob.send('JOIN #names');

  // Pretend the peer is a stock ircu2 that never announced extension support.
  h.a.session!.peer!.flags.delete('n');
  bob.reset();
  alice.send('SETNAME :Alice Renamed');

  assert.equal(bob.of('SETNAME').length, 0, 'no non-standard token was sent');
  assert.equal(
    h.b.server.network.findUser('alice')!.realname,
    'alice Tester',
    'the peer keeps the realname it knew',
  );
});

test('SETHOST is refused from a peer that is not a services server', () => {
  const h = createLinkHarness();
  h.link();

  const bob = h.b.register('bob');
  const bobNumnick = h.b.server.network.findUser('bob')!.numnick;

  // A has bob as a remote user; B receives a SETHOST for its own local user
  // from A, which is not U-lined.
  h.b.server.links!.handleLine(h.b.session!, `AA SH ${bobNumnick} evil evil.host`);

  assert.equal(h.b.server.network.findUser('bob')!.host, '127.0.0.1', 'host unchanged');
  void bob;
});

test('SETHOST from a services peer changes the target on its own server', () => {
  const h = createLinkHarness();
  h.link();

  h.b.register('bob');
  const bobNumnick = h.b.server.network.findUser('bob')!.numnick;

  // Mark the peer as a services server, as its SERVER flags would.
  h.b.session!.peer!.flags.add('s');
  h.b.server.links!.handleLine(h.b.session!, `AA SH ${bobNumnick} cservice cloak.users.test`);

  const bobOnB = h.b.server.network.findUser('bob')!;
  assert.equal(bobOnB.host, 'cloak.users.test');
  assert.equal(bobOnB.username, 'cservice');
  // And the change reached the rest of the network as a normal +h.
  assert.equal(h.a.server.network.findUser('bob')!.host, 'cloak.users.test');
});

// ------------------------------------------------------------ TOPIC rules

test('the older channel wins the topic too, and both sides converge', () => {
  const h = createLinkHarness();

  const bob = h.b.register('bob');
  bob.send('JOIN #topic');
  bob.send('TOPIC #topic :topic from the older channel');

  h.advance(60_000);

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  alice.send('TOPIC #topic :topic from the younger channel');

  h.link();

  // Not "the newest topic wins" — the *older channel* wins everything, so A
  // discards the topic it set on what turns out to be a younger incarnation.
  // What matters most is that the two agree.
  const onA = h.a.server.network.findChannel('#topic')!.topic?.text;
  const onB = h.b.server.network.findChannel('#topic')!.topic?.text;
  assert.equal(onA, 'topic from the older channel');
  assert.equal(onB, 'topic from the older channel');
});

test('within one channel incarnation, the newer topic wins', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  const bob = h.b.register('bob');
  bob.send('JOIN #topic');

  alice.send('TOPIC #topic :first');
  h.advance(5000);
  bob.send('TOPIC #topic :second');

  assert.equal(h.a.server.network.findChannel('#topic')!.topic?.text, 'second');
  assert.equal(h.b.server.network.findChannel('#topic')!.topic?.text, 'second');
});

test('a stale TOPIC replayed on the same channel is ignored', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  h.advance(5000);
  alice.send('TOPIC #topic :current');

  const channelOnB = h.b.server.network.findChannel('#topic')!;
  const setAt = channelOnB.topic!.setAt;

  // Hand B a TOPIC carrying an older topic timestamp for the same channel.
  const session = h.b.session!;
  h.b.server.links!.handleLine(
    session,
    `AAAAA T #topic ${Math.floor(channelOnB.createdAt / 1000)} ${Math.floor((setAt - 60_000) / 1000)} :stale`,
  );

  assert.equal(channelOnB.topic?.text, 'current', 'the stale update was dropped');
});

test('a topic set after linking reaches the peer with its timestamp', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  alice.send('TOPIC #topic :first');
  h.advance(1000);
  alice.send('TOPIC #topic :second');

  assert.equal(h.b.server.network.findChannel('#topic')!.topic?.text, 'second');
});

test('a topic can be cleared across a link', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  alice.send('TOPIC #topic :something');
  assert.equal(h.b.server.network.findChannel('#topic')!.topic?.text, 'something');

  h.advance(1000);
  // Clearing must not be mistaken for a stale update and silently dropped.
  alice.send('TOPIC #topic :');
  assert.equal(h.b.server.network.findChannel('#topic')!.topic, undefined);
});

test('a topic for a channel that has since been recreated is ignored', () => {
  const h = createLinkHarness();
  h.link();

  const alice = h.a.register('alice');
  alice.send('JOIN #topic');
  alice.send('TOPIC #topic :from the old channel');

  const channelOnB = h.b.server.network.findChannel('#topic')!;
  // Simulate B's copy being an older incarnation: a TOPIC quoting a *younger*
  // channel creation time than B's own must be ignored.
  channelOnB.createdAt -= 60_000;
  const before = channelOnB.topic?.text;

  h.a.server.network.findChannel('#topic')!.createdAt += 120_000;
  h.advance(1000);
  alice.send('TOPIC #topic :from a newer channel');

  assert.equal(channelOnB.topic?.text, before, 'B kept its own topic');
});

// ------------------------------------------------- timestamp conflict rules

test('the older channel timestamp wins a burst collision', () => {
  const h = createLinkHarness();

  // B creates #war first, so B's channel is older and its ops survive.
  const bob = h.b.register('bob');
  bob.send('JOIN #war');
  const olderTs = h.b.server.network.findChannel('#war')!.createdAt;

  h.advance(60_000);

  const alice = h.a.register('alice');
  alice.send('JOIN #war');
  alice.send('MODE #war +i');

  h.link();

  const onA = h.a.server.network.findChannel('#war')!;
  assert.equal(onA.createdAt, olderTs, 'A rewound to the older creation time');
  assert.ok(!onA.modes.has('i'), "A dropped the modes it set on the younger channel");
  assert.ok(
    !onA.isOp(h.a.server.network.findUser('alice')!),
    'and dropped the ops it handed out',
  );
  assert.ok(onA.isOp(h.a.server.network.findUser('bob')!), "bob's ops from the older side survive");

  // Both sides still have both members — a lost mode war must not lose users.
  assert.equal(onA.size, 2);
  assert.equal(h.b.server.network.findChannel('#war')!.size, 2);
});
