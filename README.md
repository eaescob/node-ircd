# node-ircd

An experimental Undernet-compatible IRC daemon in TypeScript, built to run on
web-native runtimes: Node/Bun today, Cloudflare Workers + Durable Objects and
Vercel Functions next.

It follows the [ircu2](https://github.com/UndernetIRC/ircu2) command and
semantic model, speaks TCP, TLS and WebSocket to clients, and delegates all
account and channel registration to
[cservice-api](https://github.com/UndernetIRC/cservice-api).

> Status: **Phases 1–3 complete.** A full client protocol with 15 IRCv3
> capabilities plus SASL and STS, and server-to-server linking over WebSocket
> carrying P10. The Cloudflare and Vercel adapters are not built yet.

## Quick start

Requires Node 22.6+ (24+ recommended — TypeScript runs natively, no build step).

```bash
npm install
cp config/ircd.example.json config/ircd.json
npm start -- --config config/ircd.json
```

Then connect any client to `localhost:6667`, or a web client to
`ws://localhost:8080/irc`.

```bash
npm test        # 97 tests, no network required
npm run typecheck
```

## Design

The single structural decision everything else follows from: **the protocol core
performs no I/O.**

```
src/
  core/            # pure — no node:net, node:tls, ws, no fetch to disk
    message.ts       IRCv3 parser/serializer (tags, 512/8191 byte limits)
    casemap.ts       rfc1459 casemapping — every lookup goes through fold()
    numnick.ts       P10 base64 numnicks, allocated per connection
    modes.ts         mode engine, mask and $a extban matching
    caps/            capability registry
    sasl/            pluggable auth; cservice-api provider
    state/           users, channels, and the network cache
    commands/        one module per command group
    effects.ts       state changes shared by local commands and remote events
    link/            P10 codec, handshake, burst, routing
    server.ts        lifecycle and cap-aware message delivery
  adapters/node/   # TCP, TLS and WebSocket listeners, plus the link transport
  config/          # zod-validated JSON
```

An adapter provides exactly one interface:

```ts
interface Transport {
  readonly id: string;
  readonly kind: 'tcp' | 'tls' | 'ws';
  readonly remote: { ip: string; port: number; secure: boolean };
  readonly localPort: number;
  send(line: string): void;
  close(reason?: string): void;
  readonly closed: boolean;
}
```

The core receives `handleLine(transport, line)` and calls `transport.send()`.
That is the whole boundary, which is why the protocol tests run entirely
in-memory with no sockets — and why the Cloudflare and Vercel adapters will not
require forking any protocol logic.

### Why this shape

Each runtime allows a different subset of what an IRC server needs:

| Target | TCP / TLS listener | WebSocket |
|---|---|---|
| Node / Bun self-hosted | yes | yes |
| Cloudflare Workers + Durable Objects | only via the Spectrum→Worker `connect()` handler (private beta) | yes, with WS Hibernation |
| Vercel Functions | no | yes, but the connection inherits the function duration cap (5 min default, 30 min max) |

So Vercel can never host a conventional IRC server — clients would be
disconnected every few minutes. Supporting it at all means a session-resume
mechanism, which is Phase 4 work and explicitly an experiment.

## What works today

**Client protocol.** `NICK` `USER` `PASS` `CAP` `AUTHENTICATE` `QUIT` `PING`
`PONG` `SETNAME` `JOIN` `PART` `TOPIC` `NAMES` `LIST` `INVITE` `KICK` `MODE`
`PRIVMSG` `NOTICE` `TAGMSG` `WHO` `WHOIS` `WHOWAS` `AWAY` `ISON` `USERHOST`
`MOTD` `LUSERS`, with ircu2 numerics and ISUPPORT.

**Channel modes** `+b` (with `$a` extbans) `+k` `+l` `+i` `+m` `+n` `+p` `+s`
`+t` `+r` `+D` `+u`, prefix modes `+o` `+v`.
**User modes** `+i` `+w` `+s` `+o` `+O` `+d` `+g` `+k` `+r` `+x`.

**IRCv3 capabilities.** `account-notify` `account-tag` `account-extban`
`away-notify` `cap-notify` `chghost` `extended-join` `invite-notify`
`message-tags` `msgid` `multi-prefix` `server-time` `setname`
`userhost-in-names`, plus `sts` and `sasl` when configured.

Nothing is advertised that is not implemented — `batch` and `labeled-response`
are deliberately absent rather than announced and ignored.

`message-tags` brings `TAGMSG` with it, which the spec requires. Client-only
(`+`-prefixed) tags are relayed verbatim on `PRIVMSG`, `NOTICE` and `TAGMSG`,
after the server's own tags and capped at the 4094-byte client budget so a
client cannot crowd out `msgid` or `account`. The `+` prefix is the trust
boundary: tags without it are only ever asserted by the server, so a client
sending `@account=admin` has it dropped rather than relayed.

Each tag is gated on its *own* capability. `server-time` and `account-tag`
predate `message-tags` and are negotiated independently, so a client asking only
for timestamps gets them — requiring `message-tags` as well would silently
withhold them from a bouncer or logger. `msgid` is defined inside the
message-tags spec and does depend on it, as do arbitrary client-only tags.

`caps.clientTagDeny` refuses named client tags and is advertised as the
`CLIENTTAGDENY` ISUPPORT token, matching ircu2. Its syntax is inverted in a way
that is easy to misread: a bare `*` denies everything, and `*` with `-name`
entries denies everything *except* those.

Two clarifications on the original capability list:

- **`websocket` is not a capability token.** It is the WebSocket transport
  binding, delivered by the WS listener. Advertising it in `CAP LS` would be
  wrong, so it is not.
- **"message-ids" is the spec name for the `msgid` capability**, which is what
  is advertised.

`sts` is advertised without a `duration` over plaintext connections, per spec —
a MITM could otherwise pin a bogus policy.

**SASL.** `PLAIN` against cservice-api. `POST /api/v1/login` returns either a
JWT or a state token when 2FA is enabled; a trailing 6-digit TOTP or
`abcde-12345` backup code is split off the password and submitted to
`/api/v1/authn/factor_verify`. The whole password is tried first, so an account
without 2FA whose password merely ends in six digits still authenticates. The
resulting JWT is verified locally against the API's JWKS and cached, so
steady-state authentication costs no round trip.

## Configuration

JSON with `//` and `/* */` comments allowed. Validation errors name the offending
path. See [`config/ircd.example.json`](config/ircd.example.json).

Behind Cloudflare, set `trustedProxies` on the WebSocket listener to the edge
ranges so `CF-Connecting-IP` is honoured — otherwise every user appears to
connect from a Cloudflare address. Headers are ignored unless the immediate peer
is in that list, so a direct client cannot spoof its own address.

## Server-to-server links

Servers link over a **WebSocket carrying P10**, the protocol ircu2 itself
speaks. One frame is one P10 line.

```
leaf                                          hub
  │  GET /link  Upgrade: websocket
  │  Authorization: Bearer <link secret>         │  gate before any P10 is spoken
  ├─────────────────────────────────────────────>│
  │  PASS :<secret>                              │
  │  SERVER irc.leaf.test 1 … J10 AB]]] +h :desc │
  ├─────────────────────────────────────────────>│
  │<──────── PASS / SERVER / burst … EB ─────────┤
  ├───────── burst … EB ────────────────────────>│
  │<════════ events, both directions ═══════════>│
```

Why WebSocket rather than HTTP POST + SSE:

- **Overhead.** `ABAAA P #chan :hello` is 20 bytes on a frame. The same event as
  a JSON envelope in an HTTP POST — headers, signature, response — is several
  hundred, and IRC traffic is almost entirely small messages.
- **Ordering.** One WS stream is ordered. Concurrent HTTP/2 POSTs are not, so a
  POST-based link would have to keep one request in flight per peer or
  reassemble from sequence numbers.
- **Liveness.** The connection closing *is* the netsplit signal. There is no
  heartbeat policy to tune.
- **Interop.** Because the payload is real P10, linking to an actual ircu2
  server later is a transport swap, not a protocol rewrite.

Loop prevention is the tree topology, not message ids: every remote server is
reachable through exactly one link, and an event is relayed to every link
*except* the one it arrived on.

**Nick collisions** are resolved per P10 when two servers rejoin holding the
same nick. The rules are not symmetric, and the third one is easy to get
backwards:

- equal nick timestamps — kill both, there is no basis to choose;
- different `user@host` — kill the **higher** timestamp; the newer claim loses;
- same `user@host` — kill the **lower** timestamp. This is one person
  reconnecting after a split, so the older entry is the stale ghost.

The timestamp compared is when the nick last changed, which deliberately does
*not* advance on a case-only change — otherwise a user could win a collision
they should lose just by re-casing their nick. Losers are removed with a `KILL`,
whose path accumulates each server it crosses.

**Keepalive.** An idle link is PINGed (`G`) and torn down if no reply arrives,
using `limits.linkPingFrequency` / `linkPingTimeout`. This is not redundant with
TCP: a peer whose machine vanishes without sending a FIN leaves a half-open
socket that looks identical to a healthy idle one, and every user behind it
would linger as a ghost forever. Any inbound traffic counts as proof of life,
not only a PONG, and the same timeout bounds how long a peer may sit in the
handshake without finishing it.

Losing a link removes every user behind it, so a dead peer does not leave
ghosts. Outbound links redial with exponential backoff (2s → 60s) and re-burst
from scratch — a link that was down for an unknown period cannot know what it
missed.

Timestamp rules follow P10: on a burst collision the **older channel timestamp
wins**, and the younger side drops its modes and the ops it granted. Members are
merged in both directions, because losing a mode war must not lose users.

### chghost, setname, and host cloaking

`chghost` needs no extension: the ircu lineage already carries a changed
ident@host as **user mode `+h user@host`** (asuka/Nefarious), both live and as a
parameter in the NICK introduction. Those mode parameters appear in an order the
spec mandates — `+r <account>`, `+h <user@host>`, `+f`, `+C`, `+c` — and are
consumed in that order rather than positionally, which is the documented place
other implementations get it wrong and read a cloak as an account name.

**Message tags cross links**, following ircu2's own implementation (PR #88,
merged July 2026): the tag section is prefixed onto the P10 line exactly as on
the client protocol, and the 512-byte limit applies to the body only.

```
@time=2026-08-18T00:48:55.262Z;+draft/typing=active ABAAA TM #chan
```

`TAGMSG` uses token `TM`, which is ircu2's own `TOK_TAGMSG`, so it is sent to
every peer rather than gated. `server-time` is federated the same way, and a
relayed message **keeps the origin's timestamp** instead of being restamped at
each hop — that is the entire reason the tag travels. Following ircu2, `@time=`
is omitted on link and state tokens (`SERVER`, `BURST`, `EB`/`EA`, `PING`/`PONG`,
`SQUIT`, and the handshake), where a timestamp means nothing and, for
services traffic that parses P10 positionally, a prefix would shift every field.

`setname` remains a genuine extension — no ircu2 token exists for a realname
change — so `RN` is sent **only to peers advertising support** via a flag letter
in their SERVER line, the same mechanism the spec uses for IPv6 and op levels. A
stock ircu2 peer never receives it.

**Host cloaking is driven by the account system, not by the user.** There is no
`+x` to set. On a successful SASL login the host comes from, in order:

1. a `host` or `vhost` claim in the cservice-api JWT, if one is present —
   cservice-api does not return one today, but it is honoured if it ever does;
2. the configured `cservice.cloakTemplate`, e.g. `{account}.users.undernet.org`;
3. otherwise the host is left alone.

A services server can also assign a host directly with P10's `SETHOST` (`SH`)
token. That is refused unless the sending peer advertised the services flag —
otherwise any linked server could rewrite any user's host. The target's own
server applies it and announces the result as a normal `+h`.

## Not built yet

- **Phase 4 — Cloudflare and Vercel adapters.**
- **Oper commands** — `OPER` `KILL` `GLINE` `JUPE` `CONNECT` `SQUIT` `STATS`
  `WALLOPS`, and HIS feature hiding.
- **Native P10 TCP linking** to real ircu2 servers. A different project from the
  HTTPS-link experiment.

## License

MIT. Not affiliated with or endorsed by Undernet.
