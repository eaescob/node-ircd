import { CaseMap, fold } from '../casemap.ts';
import { NumnickAllocator } from '../numnick.ts';
import { Channel } from './channel.ts';
import type { User } from './user.ts';

export interface RemoteServer {
  numeric: string;
  name: string;
  description: string;
  /** Numnick of the server that introduced this one; undefined for ourselves. */
  uplink: string | undefined;
  hopcount: number;
  bursted: boolean;
}

export interface WhowasEntry {
  nick: string;
  username: string;
  host: string;
  realname: string;
  account: string | undefined;
  server: string;
  at: number;
}

const WHOWAS_LIMIT = 256;

/**
 * The local cache of network state: every user, channel and topic this server
 * knows about, plus the servers it has learned of.
 *
 * Phase 3's link layer applies remote events through exactly these methods, so
 * there is one code path that mutates state regardless of whether the change
 * originated locally or arrived over a link. That is what keeps the cache and
 * the event stream from drifting apart.
 */
export class Network {
  readonly localServer: RemoteServer;
  readonly allocator: NumnickAllocator;

  readonly users = new CaseMap<User>();
  readonly channels = new CaseMap<Channel>();
  readonly servers = new Map<string, RemoteServer>();
  /** Every known user by numnick, local and remote. */
  readonly byNumnick = new Map<string, User>();

  #whowas: WhowasEntry[] = [];
  #maxLocalUsers = 0;
  #maxGlobalUsers = 0;

  constructor(local: { numeric: string; name: string; description: string }) {
    this.localServer = {
      numeric: local.numeric,
      name: local.name,
      description: local.description,
      uplink: undefined,
      hopcount: 0,
      bursted: true,
    };
    this.servers.set(local.numeric, this.localServer);
    this.allocator = new NumnickAllocator(local.numeric);
  }

  get localUserCount(): number {
    let count = 0;
    for (const user of this.byNumnick.values()) {
      if (user.isLocal && user.isRegistered) count++;
    }
    return count;
  }

  get globalUserCount(): number {
    let count = 0;
    for (const user of this.byNumnick.values()) if (user.isRegistered) count++;
    return count;
  }

  get invisibleCount(): number {
    let count = 0;
    for (const user of this.byNumnick.values()) {
      if (user.isRegistered && user.isInvisible) count++;
    }
    return count;
  }

  get operCount(): number {
    let count = 0;
    for (const user of this.byNumnick.values()) {
      if (user.isRegistered && user.isOper) count++;
    }
    return count;
  }

  get maxLocalUsers(): number {
    return this.#maxLocalUsers;
  }

  get maxGlobalUsers(): number {
    return this.#maxGlobalUsers;
  }

  /** Called once a user finishes registration, so counters exclude half-open connections. */
  noteRegistered(): void {
    this.#maxLocalUsers = Math.max(this.#maxLocalUsers, this.localUserCount);
    this.#maxGlobalUsers = Math.max(this.#maxGlobalUsers, this.globalUserCount);
  }

  addUser(user: User): void {
    this.byNumnick.set(user.numnick, user);
    if (user.nick !== '*') this.users.set(user.nick, user);
  }

  /** Publishes a user under its nick; separate from addUser because nicks arrive later. */
  bindNick(user: User, nick: string): void {
    if (user.nick !== '*') this.users.delete(user.nick);
    user.nick = nick;
    this.users.set(nick, user);
  }

  removeUser(user: User, now: number): void {
    if (user.isRegistered) {
      this.#recordWhowas(user, now);
    }
    for (const channel of [...user.channels]) {
      channel.part(user);
      if (channel.size === 0) this.channels.delete(channel.name);
    }
    if (user.nick !== '*' && this.users.get(user.nick) === user) {
      this.users.delete(user.nick);
    }
    this.byNumnick.delete(user.numnick);
    if (user.isLocal) this.allocator.release(user.numnick);
  }

  findUser(nick: string): User | undefined {
    return this.users.get(nick);
  }

  findChannel(name: string): Channel | undefined {
    return this.channels.get(name);
  }

  /** Returns the channel, creating it if absent. `created` tells the caller to op the joiner. */
  ensureChannel(name: string, now: number): { channel: Channel; created: boolean } {
    const existing = this.channels.get(name);
    if (existing) return { channel: existing, created: false };

    const channel = new Channel(name, now);
    this.channels.set(name, channel);
    return { channel, created: true };
  }

  /** Drops a channel once its last member leaves. */
  reapChannel(channel: Channel): void {
    if (channel.size === 0) this.channels.delete(channel.name);
  }

  serverName(numeric: string): string {
    return this.servers.get(numeric)?.name ?? this.localServer.name;
  }

  #recordWhowas(user: User, now: number): void {
    this.#whowas.unshift({
      nick: user.nick,
      username: user.username,
      host: user.host,
      realname: user.realname,
      account: user.account,
      server: this.serverName(user.serverNumeric),
      at: now,
    });
    if (this.#whowas.length > WHOWAS_LIMIT) this.#whowas.length = WHOWAS_LIMIT;
  }

  whowas(nick: string, limit: number): WhowasEntry[] {
    const folded = fold(nick);
    const out: WhowasEntry[] = [];
    for (const entry of this.#whowas) {
      if (fold(entry.nick) !== folded) continue;
      out.push(entry);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Every user who shares at least one channel with `user`, excluding the user
   * itself. This is the audience for account-notify, away-notify, chghost,
   * setname, QUIT and NICK.
   */
  commonAudience(user: User): Set<User> {
    const audience = new Set<User>();
    for (const channel of user.channels) {
      for (const member of channel.members.keys()) {
        if (member !== user) audience.add(member);
      }
    }
    return audience;
  }
}
