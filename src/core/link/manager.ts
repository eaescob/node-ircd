import { fold } from '../casemap.ts';
import {
  formatServerFlags,
  p10,
  parseServerFlags,
  ServerFlag,
  toP10Time,
  Token,
  type P10Message,
} from './protocol.ts';
import { LinkSession } from './session.ts';
import { applyRemote, sendBurst, splitServer } from './apply.ts';
import { serializeUser } from './burst.ts';
import type { IrcServer } from '../server.ts';
import type { User } from '../state/user.ts';
import type { LinkDirection, LinkTransport } from './transport.ts';

/**
 * Link lifecycle: handshake, burst kickoff, inbound dispatch, and teardown.
 *
 * The handshake is P10's, unchanged:
 *
 *   PASS :<secret>
 *   SERVER <name> <hops> <boot ts> <link ts> J10 <numeric>]]] +h :<description>
 *
 * Both sides send it; whoever dialled sends first. Once each has accepted the
 * other's SERVER, both burst immediately and wait for the peer's EB.
 */
export class LinkManager {
  readonly #server: IrcServer;

  constructor(server: IrcServer) {
    this.#server = server;
  }

  /**
   * Registers a new link. Deliberately sends nothing — the caller must wire up
   * inbound delivery before `beginHandshake`, or the peer's reply can arrive
   * before there is anything to receive it.
   */
  attach(transport: LinkTransport, direction: LinkDirection, expectedName?: string): LinkSession {
    const session = new LinkSession(transport, direction, this.#server.now(), expectedName);
    this.#server.hub?.add(session);
    return session;
  }

  /** Opens the handshake on an outbound link. No-op for inbound links, which reply instead. */
  beginHandshake(session: LinkSession): void {
    if (session.direction !== 'outbound') return;
    const secret = this.#secretFor(session.expectedName);
    if (secret) session.send(p10(undefined, 'PASS', [secret]));
    this.#sendServerIntro(session);
  }

  handleLine(session: LinkSession, line: string): void {
    // Anything arriving after teardown is discarded rather than answered.
    if (session.stage === 'closed') return;

    const msg = session.parse(line);
    if (!msg) return;

    session.noteActivity(this.#server.now());

    if (session.stage === 'handshake') {
      this.#handshake(session, msg);
      return;
    }

    try {
      applyRemote(this.#server, session, msg);
    } catch (cause) {
      console.error(`[link ${session.name}] failed to apply ${msg.token}:`, cause);
    }
  }

  /**
   * A dropped link is a netsplit: every user behind it must be removed, or
   * they persist as ghosts that can never be messaged or killed.
   */
  detach(session: LinkSession, reason: string): void {
    // A WebSocket that errors then closes fires teardown twice; without this
    // guard the second pass announces a second netsplit for a link that is
    // already gone.
    if (session.detached) return;
    session.detached = true;

    const server = this.#server;
    server.hub?.remove(session);

    if (session.numeric) {
      splitServer(server, session.numeric, `${server.serverName} ${session.name}`);
      // Tell the rest of the network the subtree is gone.
      server.hub?.broadcast(
        p10(server.config.server.numeric, Token.SQUIT, [
          session.name,
          '0',
          reason,
        ]),
        session,
      );
    }

    session.stage = 'closed';
  }

  /**
   * Keepalive and timeouts for every link. Driven from `IrcServer.tick()`.
   *
   * Without this a half-open link — peer machine gone, no FIN — is never
   * noticed, and every user behind it lingers as a ghost that cannot be
   * messaged or killed. TCP alone will not tell us: an idle connection with no
   * traffic looks identical to a healthy one.
   */
  tick(): void {
    const server = this.#server;
    const now = server.now();
    const { linkPingFrequency, linkPingTimeout } = server.config.limits;

    for (const session of [...(server.hub?.sessions() ?? [])]) {
      if (session.detached || session.stage === 'closed') continue;

      // A peer that connects and then says nothing must not hold a slot open.
      if (session.stage === 'handshake') {
        if ((now - session.openedAt) / 1000 > linkPingTimeout) {
          this.#drop(session, 'Handshake timeout');
        }
        continue;
      }

      if (session.awaitingPong && (now - session.lastPingSent) / 1000 > linkPingTimeout) {
        const idle = Math.round((now - session.lastActivity) / 1000);
        this.#drop(session, `Ping timeout: ${idle} seconds`);
        continue;
      }

      if (!session.awaitingPong && (now - session.lastActivity) / 1000 > linkPingFrequency) {
        session.awaitingPong = true;
        session.lastPingSent = now;
        // `<us> G <us>` — the parameter is echoed back in the PONG.
        session.sendFrom(server.config.server.numeric, Token.PING, [server.config.server.numeric]);
      }
    }
  }

  /** Closes a link and runs teardown, in that order so no further writes escape. */
  #drop(session: LinkSession, reason: string): void {
    console.warn(`[link] ${session.name}: ${reason}`);
    session.transport.close(reason);
    this.detach(session, reason);
  }

  // ----------------------------------------------------------------- handshake

  #handshake(session: LinkSession, msg: P10Message): void {
    const server = this.#server;

    switch (msg.token) {
      case 'PASS': {
        session.authenticated = false;
        // Verified against the configured secret once SERVER names the peer.
        session.receivedPassword = msg.params[0];
        return;
      }

      case 'SERVER': {
        const [name, hops, , , protocol, numericField, flagField, description] = msg.params;
        if (!name || !numericField) {
          session.fail('Malformed SERVER');
          return;
        }

        const expected = this.#linkConfigFor(name);
        if (!expected) {
          session.fail(`No link configured for ${name}`);
          return;
        }

        if (session.receivedPassword !== expected.secret) {
          session.fail('Bad link password');
          return;
        }

        const numeric = numericField.slice(0, 2);
        if (numeric === server.config.server.numeric) {
          session.fail('Numeric collision with this server');
          return;
        }
        if (server.network.servers.has(numeric)) {
          session.fail(`Server numeric ${numeric} is already on the network`);
          return;
        }

        session.authenticated = true;
        session.peer = {
          numeric,
          name,
          description: description ?? name,
          protocol: protocol ?? 'J10',
          flags: parseServerFlags(flagField),
        };

        server.network.servers.set(numeric, {
          numeric,
          name,
          description: description ?? name,
          uplink: server.config.server.numeric,
          hopcount: Number.parseInt(hops ?? '1', 10) || 1,
          bursted: false,
        });
        server.hub?.route(numeric, session);

        // Stage advances *before* anything is sent. A synchronous transport
        // delivers the peer's whole burst re-entrantly inside these sends, and
        // that cascade can legitimately reach 'linked' — assigning the stage
        // afterwards would clobber it back to 'bursting'.
        session.stage = 'bursting';

        // The side that was dialled replies in kind before bursting.
        if (session.direction === 'inbound') {
          session.send(p10(undefined, 'PASS', [expected.secret]));
          this.#sendServerIntro(session);
        }

        sendBurst(server, session);
        console.log(`[link] ${name} (${numeric}) linked via ${session.transport.description}`);
        return;
      }

      case 'ERROR': {
        session.close(msg.params[0] ?? 'peer sent ERROR');
        return;
      }

      default:
        session.fail(`Unexpected ${msg.token} during handshake`);
    }
  }

  #sendServerIntro(session: LinkSession): void {
    const server = this.#server;
    session.send(
      p10(
        undefined,
        'SERVER',
        [
          server.config.server.name,
          '1',
          toP10Time(server.startedAt),
          toP10Time(server.now()),
          'J10',
          `${server.config.server.numeric}]]]`,
          this.#flags(),
          server.config.server.description,
        ],
        true,
      ),
    );
  }

  /**
   * Our SERVER flags.
   *
   * An earlier version sent `+h`, which in P10 means "hub, hidden in /MAP" —
   * not what was intended. We advertise `6` because we send IPv6 addresses in
   * the documented encoding, and `n` to tell other node-ircd servers they may
   * send us non-standard tokens.
   */
  #flags(): string {
    const flags: string[] = [ServerFlag.IPV6, ServerFlag.EXTENSIONS];
    if (this.#server.config.server.services) flags.push(ServerFlag.SERVICES);
    return formatServerFlags(flags);
  }

  #linkConfigFor(name: string): { name: string; secret: string } | undefined {
    return this.#server.config.links.find((link) => fold(link.name) === fold(name));
  }

  #secretFor(name: string | undefined): string | undefined {
    if (name === undefined) return undefined;
    return this.#linkConfigFor(name)?.secret;
  }

  /**
   * Introduces a newly-registered local user to the network. Called once
   * registration completes, not when the connection opens — an unregistered
   * connection has no nick to announce.
   */
  announceUser(user: User): void {
    this.#server.hub?.broadcast(serializeUser(user));
  }
}
