import { CaseMap, fold } from '../casemap.ts';
import { PREFIX_CHARS, PREFIX_MODES, matchesMask, type MaskTarget } from '../modes.ts';
import type { User } from './user.ts';

export interface Membership {
  user: User;
  /** Prefix modes held on this channel, e.g. {'o'}. */
  modes: Set<string>;
  joinedAt: number;
}

export interface BanEntry {
  mask: string;
  setBy: string;
  setAt: number;
}

export interface Topic {
  text: string;
  setBy: string;
  setAt: number;
}

export class Channel {
  readonly name: string;
  /**
   * Not readonly: a burst from a server whose copy of this channel is older
   * rewinds it, which is how P10 decides who wins a channel-creation race.
   */
  createdAt: number;

  topic: Topic | undefined;
  modes = new Set<string>();
  key: string | undefined;
  limit: number | undefined;

  readonly members = new Map<User, Membership>();
  readonly bans: BanEntry[] = [];
  /** Nicks with a pending INVITE, folded. Cleared on join. */
  readonly invited = new Set<string>();

  constructor(name: string, createdAt: number) {
    this.name = name;
    this.createdAt = createdAt;
  }

  get size(): number {
    return this.members.size;
  }

  get isSecret(): boolean {
    return this.modes.has('s');
  }

  get isPrivate(): boolean {
    return this.modes.has('p');
  }

  /** Secret and private channels are hidden from LIST/WHOIS/WHO for outsiders. */
  get isHidden(): boolean {
    return this.isSecret || this.isPrivate;
  }

  has(user: User): boolean {
    return this.members.has(user);
  }

  join(user: User, now: number, modes: Iterable<string> = []): Membership {
    const membership: Membership = { user, modes: new Set(modes), joinedAt: now };
    this.members.set(user, membership);
    user.channels.add(this);
    this.invited.delete(fold(user.nick));
    return membership;
  }

  part(user: User): boolean {
    const removed = this.members.delete(user);
    if (removed) user.channels.delete(this);
    return removed;
  }

  hasMode(user: User, mode: string): boolean {
    return this.members.get(user)?.modes.has(mode) ?? false;
  }

  isOp(user: User): boolean {
    return this.hasMode(user, 'o');
  }

  isVoiced(user: User): boolean {
    return this.hasMode(user, 'v');
  }

  /** True when the user may speak: ops and voiced users bypass +m and +b. */
  canSpeak(user: User): boolean {
    if (!this.has(user)) {
      // +n forbids messages from users who are not members.
      return !this.modes.has('n');
    }
    if (this.isOp(user) || this.isVoiced(user)) return true;
    if (this.modes.has('m')) return false;
    return !this.isBanned(user);
  }

  isBanned(user: User): boolean {
    if (this.bans.length === 0) return false;
    const target: MaskTarget = {
      nick: user.nick,
      user: user.username,
      host: user.host,
      account: user.account,
    };
    return this.bans.some((ban) => matchesMask(ban.mask, target));
  }

  addBan(mask: string, setBy: string, setAt: number): boolean {
    const folded = fold(mask);
    if (this.bans.some((ban) => fold(ban.mask) === folded)) return false;
    this.bans.push({ mask, setBy, setAt });
    return true;
  }

  removeBan(mask: string): boolean {
    const folded = fold(mask);
    const index = this.bans.findIndex((ban) => fold(ban.mask) === folded);
    if (index === -1) return false;
    this.bans.splice(index, 1);
    return true;
  }

  /**
   * Renders a member's status prefix.
   *
   * With `multi-prefix` the client gets every prefix it holds, highest first
   * (`@+`); without it, only the highest, which is what older clients parse.
   */
  prefixFor(user: User, multiPrefix: boolean): string {
    const membership = this.members.get(user);
    if (!membership) return '';

    let out = '';
    for (let i = 0; i < PREFIX_MODES.length; i++) {
      if (!membership.modes.has(PREFIX_MODES[i]!)) continue;
      out += PREFIX_CHARS[i]!;
      if (!multiPrefix) break;
    }
    return out;
  }

  /**
   * Channel modes as `+modes params`.
   *
   * Parameters must appear in the same order as their mode letters, so the
   * letters are sorted first and the parameters collected in that same pass —
   * appending afterwards would silently desync the two if another
   * parameterized mode were ever added.
   */
  modeString(includeParams: boolean): { modes: string; params: string[] } {
    const flags = [...this.modes];
    if (this.key !== undefined) flags.push('k');
    if (this.limit !== undefined) flags.push('l');
    flags.sort();

    const params: string[] = [];
    if (includeParams) {
      for (const flag of flags) {
        if (flag === 'k' && this.key !== undefined) params.push(this.key);
        else if (flag === 'l' && this.limit !== undefined) params.push(String(this.limit));
      }
    }

    return { modes: flags.length > 0 ? `+${flags.join('')}` : '+', params };
  }
}

export class ChannelStore extends CaseMap<Channel> {}
