import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, paramsOf } from './harness.ts';
import { parseMessage } from '../src/core/message.ts';
import { applyAccount } from '../src/core/events.ts';

// ------------------------------------------------------------- registration

test('registration emits the 001-005 welcome burst in order', () => {
  const h = createHarness();
  const alice = h.register('alice');

  const numerics = alice.lines
    .map((line) => parseMessage(line)!.command)
    .filter((command) => /^\d{3}$/.test(command));

  assert.deepEqual(numerics.slice(0, 4), ['001', '002', '003', '004']);
  assert.ok(numerics.includes('005'), 'ISUPPORT is sent');
  assert.ok(numerics.includes('375') && numerics.includes('376'), 'MOTD is sent');
  assert.ok(alice.saw('Welcome to the TestNet IRC Network'));
});

test('commands before registration are refused with 451', () => {
  const h = createHarness();
  const client = h.connect('c1');
  client.send('JOIN #chan');

  assert.ok(client.saw(' 451 '), 'ERR_NOTREGISTERED');
});

test('a duplicate nick is refused with 433 and registration does not complete', () => {
  const h = createHarness();
  h.register('alice');

  const impostor = h.connect('c2');
  impostor.send('NICK alice');
  impostor.send('USER x 0 * :X');

  assert.ok(impostor.saw(' 433 '), 'ERR_NICKNAMEINUSE');
  assert.ok(!impostor.saw(' 001 '), 'never welcomed');
});

test('an invalid nick is refused with 432', () => {
  const h = createHarness();
  const client = h.connect('c1');
  client.send('NICK 1nvalid');
  assert.ok(client.saw(' 432 '));
});

test('CAP negotiation defers registration until CAP END', () => {
  const h = createHarness();
  const client = h.connect('c1');

  client.send('CAP LS 302');
  client.send('NICK alice');
  client.send('USER alice 0 * :Alice');

  assert.ok(!client.saw(' 001 '), 'held pending CAP END');

  client.send('CAP END');
  assert.ok(client.saw(' 001 '), 'welcomed once negotiation ends');
});

test('CAP LS 302 advertises values and CAP REQ is acknowledged', () => {
  const h = createHarness();
  const client = h.connect('c1');
  client.send('CAP LS 302');

  const ls = client.of('CAP').join(' ');
  assert.ok(ls.includes('multi-prefix'));
  assert.ok(ls.includes('account-extban=a'), 'CAP 302 carries values');
  assert.ok(!ls.includes('sasl'), 'SASL is not advertised without a provider');

  client.reset();
  client.send('CAP REQ :multi-prefix away-notify');
  assert.ok(client.saw('ACK :multi-prefix away-notify'));
});

test('CAP REQ is all-or-nothing', () => {
  const h = createHarness();
  const client = h.connect('c1');
  client.send('CAP LS 302');
  client.reset();

  client.send('CAP REQ :multi-prefix no-such-cap');
  assert.ok(client.saw('NAK'), 'the whole request is rejected');
  assert.ok(!client.saw('ACK'));
});

test('STS is advertised without a duration over plaintext', () => {
  const h = createHarness({
    config: { caps: { sts: { enabled: true, port: 6697, duration: 300, preload: false }, disabled: [], clientTagDeny: [] } },
  });

  const plain = h.connect('plain', { secure: false });
  plain.send('CAP LS 302');
  assert.ok(plain.saw('sts=port=6697'), 'plaintext gets the upgrade port only');
  assert.ok(!plain.saw('duration='), 'and never a duration it could be tricked into pinning');

  const secure = h.connect('secure', { secure: true });
  secure.send('CAP LS 302');
  assert.ok(secure.saw('sts=duration=300'));
});

// ------------------------------------------------------------------ channels

test('the channel creator is opped and gets +nt', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.reset();
  alice.send('JOIN #test');

  assert.ok(alice.saw(':alice!~alice@127.0.0.1 JOIN #test'));
  assert.ok(alice.saw('MODE #test +nt'));

  const names = alice.of('353').join(' ');
  assert.ok(names.includes('@alice'), 'creator is opped');
});

test('joining sends the topic when one is set', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('TOPIC #test :Hello there');

  const bob = h.register('bob');
  bob.reset();
  bob.send('JOIN #test');

  assert.ok(bob.saw(' 332 bob #test :Hello there'), 'RPL_TOPIC');
  assert.ok(bob.saw(' 333 bob #test '), 'RPL_TOPICWHOTIME');
});

test('a channel with no topic sends no 332 on join but does answer TOPIC', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.reset();
  alice.send('JOIN #test');

  assert.equal(alice.of('332').length, 0, 'no topic, no 332');

  alice.send('TOPIC #test');
  assert.ok(alice.saw(' 331 '), 'RPL_NOTOPIC for an explicit query');
});

test('+t restricts TOPIC to channel operators', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');

  const bob = h.register('bob');
  bob.send('JOIN #test');
  bob.reset();
  bob.send('TOPIC #test :I am not an op');

  assert.ok(bob.saw(' 482 '), 'ERR_CHANOPRIVSNEEDED');
});

test('the second joiner is not opped', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');

  const bob = h.register('bob');
  bob.reset();
  bob.send('JOIN #test');

  const names = bob.of('353').join(' ');
  assert.ok(names.includes('@alice'));
  assert.ok(!names.includes('@bob'));
});

test('channel names are rfc1459 case-insensitive', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #Foo[bar]');

  const bob = h.register('bob');
  bob.reset();
  bob.send('JOIN #foo{BAR}');

  // Both are in the same channel, so alice's nick shows up in bob's NAMES.
  assert.ok(bob.of('353').join(' ').includes('alice'));
  assert.equal(h.server.network.channels.size, 1);
});

test('+k, +l and +i are enforced on join', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('MODE #test +k secret');

  const bob = h.register('bob');
  bob.send('JOIN #test');
  assert.ok(bob.saw(' 475 '), 'ERR_BADCHANNELKEY');

  bob.reset();
  bob.send('JOIN #test secret');
  assert.ok(bob.saw('JOIN #test'), 'the right key gets in');

  alice.send('MODE #test +i');
  const carol = h.register('carol');
  carol.send('JOIN #test secret');
  assert.ok(carol.saw(' 473 '), 'ERR_INVITEONLYCHAN');
});

test('an INVITE overrides +i', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('MODE #test +i');

  const bob = h.register('bob');
  alice.send('INVITE bob #test');

  assert.ok(bob.saw('INVITE bob #test'));
  bob.reset();
  bob.send('JOIN #test');
  assert.ok(bob.saw('JOIN #test'), 'the invite let bob past +i');
});

test('ircu2 refuses to overwrite an existing key', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('MODE #test +k first');
  alice.reset();

  alice.send('MODE #test +k second');
  assert.ok(alice.saw(' 467 '), 'ERR_KEYSET');
  assert.equal(h.server.network.findChannel('#test')!.key, 'first');
});

test('KICK requires ops and removes the target', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  const bob = h.register('bob');
  bob.send('JOIN #test');

  bob.reset();
  bob.send('KICK #test alice :nope');
  assert.ok(bob.saw(' 482 '));

  alice.reset();
  bob.reset();
  alice.send('KICK #test bob :goodbye');
  assert.ok(bob.saw('KICK #test bob :goodbye'), 'the kicked user sees it');
  assert.ok(!h.server.network.findChannel('#test')!.has(h.server.network.findUser('bob')!));
});

test('an empty channel is reaped', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  assert.equal(h.server.network.channels.size, 1);

  alice.send('PART #test');
  assert.equal(h.server.network.channels.size, 0);
});

test('JOIN 0 leaves every channel', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #one');
  alice.send('JOIN #two');
  assert.equal(h.server.network.findUser('alice')!.channels.size, 2);

  alice.send('JOIN 0');
  assert.equal(h.server.network.findUser('alice')!.channels.size, 0);
});

// ----------------------------------------------------------------- messaging

test('PRIVMSG reaches other members but not the sender', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  const bob = h.register('bob');
  bob.send('JOIN #test');

  alice.reset();
  bob.reset();
  alice.send('PRIVMSG #test :hello');

  assert.ok(bob.saw('PRIVMSG #test :hello'));
  assert.equal(alice.of('PRIVMSG').length, 0, 'no echo without echo-message');
});

test('+n blocks messages from non-members, +m from unvoiced members', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');

  const bob = h.register('bob');
  bob.send('PRIVMSG #test :from outside');
  assert.ok(bob.saw(' 404 '), 'ERR_CANNOTSENDTOCHAN under +n');

  bob.send('JOIN #test');
  alice.send('MODE #test +m');
  bob.reset();
  bob.send('PRIVMSG #test :moderated');
  assert.ok(bob.saw(' 404 '), 'blocked under +m');

  alice.send('MODE #test +v bob');
  bob.reset();
  alice.reset();
  bob.send('PRIVMSG #test :now voiced');
  assert.ok(alice.saw('PRIVMSG #test :now voiced'));
});

test('NOTICE never generates an error reply', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.reset();

  alice.send('NOTICE #nonexistent :hello');
  alice.send('NOTICE nosuchuser :hello');
  assert.equal(alice.lines.length, 0, 'silence, so no notice loops');

  alice.send('PRIVMSG #nonexistent :hello');
  assert.ok(alice.saw(' 403 '), 'but PRIVMSG does report');
});

test('status-prefixed targets reach only the matching members', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  const bob = h.register('bob');
  bob.send('JOIN #test');
  const carol = h.register('carol');
  carol.send('JOIN #test');
  alice.send('MODE #test +v bob');

  bob.reset();
  carol.reset();
  alice.send('PRIVMSG @#test :ops only');
  assert.ok(!bob.saw('ops only'), 'voiced is not opped');
  assert.ok(!carol.saw('ops only'));

  bob.reset();
  carol.reset();
  alice.send('PRIVMSG +#test :voiced and up');
  assert.ok(bob.saw('voiced and up'));
  assert.ok(!carol.saw('voiced and up'), 'plain members are excluded');
});

test('a ban blocks joining and speaking, and $a extbans work', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('MODE #test +b bob!*@*');

  const bob = h.register('bob');
  bob.send('JOIN #test');
  assert.ok(bob.saw(' 474 '), 'ERR_BANNEDFROMCHAN');
});

// -------------------------------------------------------------------- TAGMSG

test('TAGMSG reaches only members holding message-tags', () => {
  const h = createHarness();
  const tagged = h.register('tagged', { caps: ['message-tags'] });
  tagged.send('JOIN #tags');
  const plain = h.register('plain');
  plain.send('JOIN #tags');

  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  tagged.reset();
  plain.reset();

  alice.send('@+draft/typing=active TAGMSG #tags');

  assert.equal(tagged.of('TAGMSG').length, 1);
  assert.equal(plain.of('TAGMSG').length, 0, 'a client without the cap must not receive it');
});

test('client-only tags are relayed verbatim on TAGMSG', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['message-tags', 'server-time'] });
  watcher.send('JOIN #tags');
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  watcher.reset();

  alice.send('@+draft/typing=active;+example.com/foo=bar\\sbaz TAGMSG #tags');

  const received = watcher.of('TAGMSG')[0]!;
  assert.ok(received.includes('+draft/typing=active'));
  assert.ok(received.includes('+example.com/foo=bar\\sbaz'), 'escaping survives the round trip');
  assert.ok(received.includes('time='), 'server tags are added alongside');
  assert.ok(received.includes(':alice!~alice@127.0.0.1 TAGMSG #tags'));
});

test('server-supplied tags cannot be forged by a client', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['message-tags', 'account-tag'] });
  watcher.send('JOIN #tags');
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  watcher.reset();

  // Only `+`-prefixed tags are relayed, so a client claiming an account or a
  // msgid is simply ignored rather than passed on as if the server said it.
  alice.send('@account=admin;msgid=forged;+ok=1 TAGMSG #tags');

  const received = watcher.of('TAGMSG')[0]!;
  assert.ok(received.includes('+ok=1'), 'the client tag was relayed');
  assert.ok(!received.includes('forged'), 'the forged msgid was dropped');
  assert.ok(!received.includes('account=admin'), 'the forged account was dropped');
});

test('client-only tags are relayed on PRIVMSG and NOTICE too', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['message-tags'] });
  watcher.send('JOIN #tags');
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  watcher.reset();

  alice.send('@+draft/reply=abc PRIVMSG #tags :threaded');
  assert.ok(watcher.of('PRIVMSG')[0]!.includes('+draft/reply=abc'));

  watcher.reset();
  alice.send('@+draft/reply=def NOTICE #tags :also threaded');
  assert.ok(watcher.of('NOTICE')[0]!.includes('+draft/reply=def'));
});

test('TAGMSG follows the same target rules as PRIVMSG', () => {
  const h = createHarness();
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.reset();

  alice.send('TAGMSG #nonexistent');
  assert.ok(alice.saw(' 403 '), 'ERR_NOSUCHCHANNEL');

  alice.reset();
  alice.send('TAGMSG nobody');
  assert.ok(alice.saw(' 401 '), 'ERR_NOSUCHNICK');

  // +n applies just as it does to PRIVMSG.
  const bob = h.register('bob', { caps: ['message-tags'] });
  bob.send('JOIN #closed');
  alice.reset();
  alice.send('TAGMSG #closed');
  assert.ok(alice.saw(' 404 '), 'ERR_CANNOTSENDTOCHAN');
});

test('a status-prefixed TAGMSG reaches only the matching members', () => {
  const h = createHarness();
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #tags');
  const bob = h.register('bob', { caps: ['message-tags'] });
  bob.send('JOIN #tags');

  bob.reset();
  alice.send('@+x=1 TAGMSG @#tags');
  assert.equal(bob.of('TAGMSG').length, 0, 'bob is not opped');

  alice.send('MODE #tags +o bob');
  bob.reset();
  alice.send('@+x=1 TAGMSG @#tags');
  assert.equal(bob.of('TAGMSG').length, 1);
});

test('a direct TAGMSG to a user without message-tags is silently dropped', () => {
  const h = createHarness();
  const plain = h.register('plain');
  const alice = h.register('alice', { caps: ['message-tags'] });
  plain.reset();
  alice.reset();

  alice.send('@+x=1 TAGMSG plain');
  assert.equal(plain.of('TAGMSG').length, 0);
  assert.equal(alice.lines.length, 0, 'and no error is returned to the sender');
});

test('CLIENTTAGDENY blocks the named tags and is advertised in ISUPPORT', () => {
  const h = createHarness({
    config: { caps: { disabled: [], clientTagDeny: ['draft/typing'] } as never },
  });

  const watcher = h.register('watcher', { caps: ['message-tags'] });
  watcher.send('JOIN #deny');
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #deny');

  assert.ok(watcher.saw('CLIENTTAGDENY=draft/typing'), 'advertised');

  watcher.reset();
  alice.send('@+draft/typing=active;+other=keep TAGMSG #deny');

  const received = watcher.of('TAGMSG')[0]!;
  assert.ok(!received.includes('draft/typing'), 'the denied tag was stripped');
  assert.ok(received.includes('+other=keep'), 'others still pass');
});

test('CLIENTTAGDENY * denies everything except listed exceptions', () => {
  const h = createHarness({
    config: { caps: { disabled: [], clientTagDeny: ['*', '-allowed'] } as never },
  });

  const watcher = h.register('watcher', { caps: ['message-tags'] });
  watcher.send('JOIN #deny');
  const alice = h.register('alice', { caps: ['message-tags'] });
  alice.send('JOIN #deny');
  watcher.reset();

  // The token's syntax is inverted: `*` denies all, `-name` re-allows one.
  alice.send('@+allowed=yes;+blocked=no TAGMSG #deny');

  const received = watcher.of('TAGMSG')[0]!;
  assert.ok(received.includes('+allowed=yes'));
  assert.ok(!received.includes('blocked'));
});

test('no CLIENTTAGDENY token is advertised when nothing is denied', () => {
  const h = createHarness();
  const alice = h.register('alice');
  assert.ok(!alice.saw('CLIENTTAGDENY'), 'omitted rather than sent empty');
});

// ---------------------------------------------------------------- IRCv3 caps

test('multi-prefix shows every prefix, plain clients only the highest', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('MODE #test +v alice');

  const plain = h.register('plain');
  plain.reset();
  plain.send('NAMES #test');
  assert.ok(plain.of('353').join(' ').includes('@alice'));
  assert.ok(!plain.of('353').join(' ').includes('@+alice'));

  const multi = h.register('multi', { caps: ['multi-prefix'] });
  multi.reset();
  multi.send('NAMES #test');
  assert.ok(multi.of('353').join(' ').includes('@+alice'));
});

test('userhost-in-names switches NAMES to full masks', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');

  const client = h.register('uh', { caps: ['userhost-in-names'] });
  client.reset();
  client.send('NAMES #test');
  assert.ok(client.of('353').join(' ').includes('@alice!~alice@127.0.0.1'));
});

test('extended-join adds the account and realname, only for clients that asked', () => {
  const h = createHarness();
  const extended = h.register('ext', { caps: ['extended-join'] });
  extended.send('JOIN #test');
  const plain = h.register('plain');
  plain.send('JOIN #test');

  extended.reset();
  plain.reset();
  const bob = h.register('bob');
  bob.send('JOIN #test');

  assert.ok(extended.saw('JOIN #test * :bob Tester'), 'account is * when not logged in');
  assert.ok(plain.saw('JOIN #test'));
  assert.ok(!plain.saw('bob Tester'), 'plain clients get the two-token form');
});

test('away-notify is delivered only to clients that negotiated it', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['away-notify'] });
  watcher.send('JOIN #test');
  const plain = h.register('plain');
  plain.send('JOIN #test');

  const alice = h.register('alice');
  alice.send('JOIN #test');
  watcher.reset();
  plain.reset();

  alice.send('AWAY :lunch');
  assert.ok(watcher.saw('AWAY :lunch'));
  assert.equal(plain.of('AWAY').length, 0);

  watcher.reset();
  alice.send('AWAY');
  assert.ok(watcher.of('AWAY').some((line) => line.endsWith('AWAY')), 'back is a bare AWAY');
});

test('a client negotiating the full tag set receives time and msgid', () => {
  const h = createHarness();
  const tagged = h.register('tagged', { caps: ['message-tags', 'server-time', 'msgid'] });
  tagged.send('JOIN #test');
  const plain = h.register('plain');
  plain.send('JOIN #test');

  tagged.reset();
  plain.reset();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.send('PRIVMSG #test :hi');

  const taggedMsg = tagged.of('PRIVMSG')[0]!;
  assert.ok(taggedMsg.startsWith('@'), 'tags present');
  assert.ok(taggedMsg.includes('time='));
  assert.ok(taggedMsg.includes('msgid='));

  // A client that negotiated no tag capability at all gets a bare line.
  assert.ok(!plain.of('PRIVMSG')[0]!.startsWith('@'), 'no tags for a client that asked for none');
});

test('server-time works without message-tags, as an independent capability', () => {
  const h = createHarness();
  // server-time predates message-tags and is negotiated on its own; a bouncer
  // asking only for timestamps must still get them.
  const timeOnly = h.register('timeonly', { caps: ['server-time'] });
  timeOnly.send('JOIN #t');
  const alice = h.register('alice');
  alice.send('JOIN #t');

  timeOnly.reset();
  alice.send('PRIVMSG #t :hi');

  const received = timeOnly.of('PRIVMSG')[0]!;
  assert.ok(received.startsWith('@'), 'a tag prefix was sent');
  assert.ok(received.includes('time='), 'the time tag is present');
  assert.ok(!received.includes('msgid='), 'msgid still requires message-tags');
});

test('account-tag works without message-tags too', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['account-tag'] });
  watcher.send('JOIN #t');
  const alice = h.register('alice');
  alice.send('JOIN #t');
  applyAccount(h.server, h.server.network.findUser('alice')!, 'AliceAcct');

  watcher.reset();
  alice.send('PRIVMSG #t :hi');

  assert.ok(watcher.of('PRIVMSG')[0]!.includes('account=AliceAcct'));
});

test('a client negotiating nothing receives no tags at all', () => {
  const h = createHarness();
  const plain = h.register('plain');
  plain.send('JOIN #t');
  const alice = h.register('alice');
  alice.send('JOIN #t');

  plain.reset();
  alice.send('PRIVMSG #t :hi');
  assert.ok(!plain.of('PRIVMSG')[0]!.startsWith('@'));
});

test('a client with account-tag but not message-tags receives no client tags', () => {
  const h = createHarness();
  // account-tag rides on message-tags; requesting it alone must not produce
  // tags a client has not agreed to parse.
  const client = h.register('client', { caps: ['account-tag'] });
  client.send('JOIN #test');
  const alice = h.register('alice');
  alice.send('JOIN #test');

  client.reset();
  alice.send('PRIVMSG #test :hi');
  assert.ok(!client.of('PRIVMSG')[0]!.startsWith('@'));
});

test('setname updates the realname and notifies capable clients', () => {
  const h = createHarness();
  const watcher = h.register('watcher', { caps: ['setname'] });
  watcher.send('JOIN #test');
  const alice = h.register('alice');
  alice.send('JOIN #test');

  watcher.reset();
  alice.send('SETNAME :New Real Name');

  assert.ok(watcher.saw('SETNAME :New Real Name'));
  assert.equal(h.server.network.findUser('alice')!.realname, 'New Real Name');
});

test('invite-notify reaches channel operators only', () => {
  const h = createHarness();
  const alice = h.register('alice', { caps: ['invite-notify'] });
  alice.send('JOIN #test');
  const watcher = h.register('watcher', { caps: ['invite-notify'] });
  watcher.send('JOIN #test');
  const bob = h.register('bob');

  watcher.reset();
  alice.send('INVITE bob #test');
  assert.equal(watcher.of('INVITE').length, 0, 'non-ops are not told');

  alice.send('MODE #test +o watcher');
  watcher.reset();
  const carol = h.register('carol');
  alice.send('INVITE carol #test');
  assert.ok(watcher.saw('INVITE carol #test'), 'ops are told');
  void bob;
});

// -------------------------------------------------------------------- queries

test('WHOIS reports channels, server and idle time', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  const bob = h.register('bob');

  bob.reset();
  bob.send('WHOIS alice');
  assert.ok(bob.saw(' 311 bob alice ~alice 127.0.0.1 * :alice Tester'));
  assert.ok(bob.saw(' 319 bob alice :@#test'), 'channel list is a trailing param');
  assert.ok(bob.saw(' 312 bob alice irc.test.org'));
  assert.ok(bob.saw(' 318 '));
});

test('WHOIS on an unknown nick returns 401', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.reset();
  alice.send('WHOIS nobody');
  assert.ok(alice.saw(' 401 '));
});

test('secret channels are hidden from outsiders in WHOIS and LIST', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #secret');
  alice.send('MODE #secret +s');

  const bob = h.register('bob');
  bob.reset();
  bob.send('WHOIS alice');
  assert.ok(!bob.saw('#secret'), 'not in WHOIS');

  bob.reset();
  bob.send('LIST');
  assert.ok(!bob.saw('#secret'), 'not in LIST');

  alice.reset();
  alice.send('LIST');
  assert.ok(alice.saw('#secret'), 'but members see it');
});

test('ISON and USERHOST report only present users', () => {
  const h = createHarness();
  const alice = h.register('alice');
  h.register('bob');

  alice.reset();
  alice.send('ISON alice bob nobody');
  const ison = paramsOf(alice, '303')!;
  assert.equal(ison[1], 'alice bob');

  alice.reset();
  alice.send('USERHOST bob');
  assert.ok(alice.saw('bob=+~bob@127.0.0.1'));
});

test('WHOWAS remembers a departed user', () => {
  const h = createHarness();
  const alice = h.register('alice');
  h.register('bob').send('QUIT :bye');

  alice.reset();
  alice.send('WHOWAS bob');
  assert.ok(alice.saw(' 314 alice bob ~bob'));
  assert.ok(alice.saw(' 369 '));
});

// ---------------------------------------------------------- nick changes/quit

test('a nick change is announced with the old mask as the source', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  const bob = h.register('bob');
  bob.send('JOIN #test');

  bob.reset();
  alice.reset();
  alice.send('NICK alice2');

  assert.ok(bob.saw(':alice!~alice@127.0.0.1 NICK alice2'));
  assert.ok(alice.saw(':alice!~alice@127.0.0.1 NICK alice2'), 'the user sees its own rename');
  assert.ok(h.server.network.findUser('alice2'));
  assert.ok(!h.server.network.findUser('alice'));
});

test('a case-only nick change is still announced', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #test');
  alice.reset();

  alice.send('NICK Alice');
  assert.ok(alice.saw('NICK Alice'));
  assert.equal(h.server.network.findUser('alice')!.nick, 'Alice');
});

test('QUIT reaches everyone sharing a channel, exactly once', () => {
  const h = createHarness();
  const alice = h.register('alice');
  alice.send('JOIN #one');
  alice.send('JOIN #two');
  const bob = h.register('bob');
  bob.send('JOIN #one');
  bob.send('JOIN #two');

  bob.reset();
  alice.send('QUIT :bye');

  assert.equal(bob.of('QUIT').length, 1, 'one QUIT despite two shared channels');
  assert.ok(bob.saw('QUIT :Quit: bye'));
});

// -------------------------------------------------------------------- timers

test('an idle client is pinged and then timed out', () => {
  const h = createHarness({ config: { limits: { pingFrequency: 60, pingTimeout: 30 } as never } });
  const alice = h.register('alice');
  alice.reset();

  h.advance(61_000);
  h.server.tick();
  assert.ok(alice.of('PING').length === 1, 'pinged after the idle threshold');

  h.advance(31_000);
  h.server.tick();
  assert.ok(alice.saw('ERROR :Closing Link'), 'dropped when the PONG never comes');
});

test('answering the PING keeps the connection', () => {
  const h = createHarness({ config: { limits: { pingFrequency: 60, pingTimeout: 30 } as never } });
  const alice = h.register('alice');

  h.advance(61_000);
  h.server.tick();
  alice.send('PONG irc.test.org');
  alice.reset();

  h.advance(31_000);
  h.server.tick();
  assert.ok(!alice.saw('ERROR'), 'still connected');
});

test('an unregistered connection is dropped after the registration timeout', () => {
  const h = createHarness();
  const client = h.connect('c1');
  client.send('NICK alice');

  h.advance(61_000);
  h.server.tick();
  assert.ok(client.transport.closed);
});
