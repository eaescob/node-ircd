/**
 * The P10 line protocol, as spoken by ircu2.
 *
 * Links carry P10 lines rather than a bespoke JSON envelope. That choice buys
 * two things: the wire overhead is tiny (`ABAAA P #chan :hello` is 20 bytes
 * where the equivalent JSON is ~150), and — more importantly — it means
 * speaking to a real ircu2 server later is a *transport* change, not a protocol
 * rewrite. The same encoder feeds a WebSocket frame or a TCP socket.
 *
 * Post-handshake, every line is:
 *
 *   <source> <token> [params...] [:trailing]
 *
 * where <source> is a 2-character server numeric or a 5-character client
 * numnick. Note that the source is a *bare* first token, not a `:`-prefixed
 * prefix as in the client protocol, and it is case-sensitive — so this cannot
 * reuse the client-side message parser, which uppercases the command.
 */

import { decodeNumeric, encodeNumeric } from '../numnick.ts';
import { formatTagString, parseTagString } from '../message.ts';

/** P10 message tokens. The wire uses the short form; the long names are for humans. */
export const Token = {
  SERVER: 'S',
  NICK: 'N',
  BURST: 'B',
  END_OF_BURST: 'EB',
  END_OF_BURST_ACK: 'EA',
  JOIN: 'J',
  CREATE: 'C',
  PART: 'L',
  QUIT: 'Q',
  MODE: 'M',
  KICK: 'K',
  KILL: 'D',
  TOPIC: 'T',
  PRIVMSG: 'P',
  NOTICE: 'O',
  ACCOUNT: 'AC',
  AWAY: 'A',
  SQUIT: 'SQ',
  PING: 'G',
  PONG: 'Z',
  /**
   * SETHOST, from snircd/QuakeNet. A services (U-lined) server sends this to
   * change another user's ident and host; the target's own server applies it
   * and announces the result as `+h user@host`.
   */
  SETHOST: 'SH',
  /**
   * SETNAME is *not* standard P10 — no ircu2 or Nefarious token exists for a
   * realname change. `RN` is verified free against the Nefarious2 token table
   * and is only ever sent to peers that advertised the extension flag, so a
   * real ircu2 peer never sees it.
   */
  SETNAME: 'RN',
  /**
   * TAGMSG. Matches ircu2's `TOK_TAGMSG` exactly, so it is sent to every peer
   * rather than gated behind our extension flag — a modern ircu2 understands
   * it. The tags themselves ride in the line's tag prefix, not a parameter.
   */
  TAGMSG: 'TM',
} as const;

/**
 * SERVER flag letters. `h`, `s`, `6` and `o` are defined by the P10 spec;
 * unknown letters are ignored by every implementation, which makes this the
 * protocol-native place to negotiate an extension.
 */
export const ServerFlag = {
  /** Hub, hidden in /MAP. */
  HIDDEN_HUB: 'h',
  /** Services server; may send SETHOST and other privileged tokens. */
  SERVICES: 's',
  /** Understands IPv6 addresses in the NICK intro. */
  IPV6: '6',
  /**
   * node-ircd extensions. Only `RN` (SETNAME) needs this now — TAGMSG is
   * standard ircu2, and message tags ride the line prefix, which any P10
   * parser that follows PR #88 already skips.
   */
  EXTENSIONS: 'n',
} as const;

export function parseServerFlags(field: string | undefined): Set<string> {
  // The spec allows a literal "0" for implementations with no flags support.
  if (!field || field === '0') return new Set();
  return new Set(field.startsWith('+') ? field.slice(1) : field);
}

export function formatServerFlags(flags: Iterable<string>): string {
  const letters = [...flags].join('');
  return letters === '' ? '0' : `+${letters}`;
}

/**
 * The handshake words, which are spelled out rather than tokenized because
 * they are exchanged before either side knows the other's numeric.
 */
export const HANDSHAKE = { PASS: 'PASS', SERVER: 'SERVER', ERROR: 'ERROR' } as const;

export type TokenName = (typeof Token)[keyof typeof Token];

/**
 * P10 tokens that must never carry a `@time=` tag.
 *
 * These are link and state messages rather than anything a client will ever
 * see, so a timestamp is meaningless on them. ircu2 additionally excludes
 * XQUERY/XREPLY because services parse P10 fields positionally and a tag prefix
 * shifts every field — we have no XQUERY yet, but the reasoning is worth
 * keeping in view before adding one.
 */
const S2S_TIME_EXEMPT = new Set<string>([
  'S',
  'B',
  'EB',
  'EA',
  'G',
  'Z',
  'SQ',
  'PASS',
  'SERVER',
  'ERROR',
]);

/** Whether a `@time=` tag belongs on an outgoing S2S line with this token. */
export function s2sNeedsTime(token: string): boolean {
  return !S2S_TIME_EXEMPT.has(token.toUpperCase());
}

export interface P10Message {
  /**
   * IRCv3 tags carried on the line.
   *
   * ircu2 gained these in PR #88: the tag section is prefixed to the P10 line
   * exactly as on the client protocol, and the 512-byte limit applies to the
   * body only. A parser that does not expect them silently drops every tagged
   * line a modern peer sends.
   */
  tags: Map<string, string>;
  /** Numnick of the originating server or client; absent during the handshake. */
  source: string | undefined;
  token: string;
  params: string[];
  /**
   * Emit the final parameter as `:trailing` even when it has no space. A burst
   * ban list is always a trailing parameter, but a channel with exactly one ban
   * has no space in it — without this, one-ban and many-ban bursts would be
   * serialized differently.
   */
  forceTrailing?: boolean | undefined;
}

/**
 * Splits a line into space-separated params, honouring a single `:trailing`.
 *
 * `trailing` reports whether the final parameter was `:`-prefixed, so a parsed
 * message re-serializes byte-identically. Without it, relaying a line with a
 * single-word trailing parameter would silently drop the colon.
 */
function splitParams(text: string): { params: string[]; trailing: boolean } {
  const params: string[] = [];
  let rest = text;
  let trailing = false;

  while (rest.length > 0) {
    if (rest.startsWith(':')) {
      params.push(rest.slice(1));
      trailing = true;
      break;
    }
    const space = rest.indexOf(' ');
    if (space === -1) {
      params.push(rest);
      break;
    }
    const token = rest.slice(0, space);
    if (token !== '') params.push(token);
    rest = rest.slice(space + 1);
  }

  return { params, trailing };
}

/**
 * Parses a P10 line.
 *
 * `expectSource` is false only during the handshake, where PASS and the first
 * SERVER arrive with no source because the peer's numeric is not yet known.
 */
export function parseP10(line: string, expectSource = true): P10Message | undefined {
  let clean = line.replace(/[\r\n]/g, '').replace(/^ +/, '');
  if (clean === '') return undefined;

  // A leading tag section, as ircu2 sends since PR #88.
  let tags = new Map<string, string>();
  if (clean.startsWith('@')) {
    const space = clean.indexOf(' ');
    if (space === -1) return undefined;
    tags = parseTagString(clean.slice(1, space));
    clean = clean.slice(space + 1).replace(/^ +/, '');
    if (clean === '') return undefined;
  }

  const { params: tokens, trailing } = splitParams(clean);
  if (tokens.length === 0) return undefined;

  if (!expectSource) {
    const [token, ...params] = tokens as [string, ...string[]];
    return { tags, source: undefined, token: token.toUpperCase(), params, forceTrailing: trailing };
  }

  // A sourceless SERVER/PASS/ERROR may still arrive on an established link
  // (notably the very first SERVER after PASS), so detect by shape: a source is
  // exactly 2 or 5 characters and is never a known bare command word.
  const first = tokens[0]!;
  const looksLikeSource = (first.length === 2 || first.length === 5) && !isBareCommand(first);

  if (!looksLikeSource) {
    const [token, ...params] = tokens as [string, ...string[]];
    return { tags, source: undefined, token: token.toUpperCase(), params, forceTrailing: trailing };
  }

  const token = tokens[1];
  if (token === undefined) return undefined;

  return {
    tags,
    source: first,
    token: token.toUpperCase(),
    params: tokens.slice(2),
    forceTrailing: trailing,
  };
}

/**
 * Two-character tokens are ambiguous with server numerics — `EB` is both a
 * valid numeric and the end-of-burst token. Disambiguation is positional: a
 * token in first position is only a command if it is one of the handshake
 * words, which are all longer than 2 characters.
 */
function isBareCommand(text: string): boolean {
  const upper = text.toUpperCase();
  return upper === 'PASS' || upper === 'SERVER' || upper === 'ERROR';
}

export function serializeP10(msg: P10Message): string {
  const parts: string[] = [];
  if (msg.tags.size > 0) parts.push(`@${formatTagString(msg.tags)}`);
  if (msg.source !== undefined) parts.push(msg.source);
  parts.push(msg.token);

  for (let i = 0; i < msg.params.length; i++) {
    const param = msg.params[i]!;
    const isLast = i === msg.params.length - 1;
    const trailing =
      isLast && (msg.forceTrailing || param === '' || param.includes(' ') || param.startsWith(':'));
    parts.push(trailing ? `:${param}` : param);
  }

  return parts.join(' ');
}

export function p10(
  source: string | undefined,
  token: string,
  params: string[] = [],
  forceTrailing = false,
  tags: ReadonlyMap<string, string> = new Map(),
): string {
  return serializeP10({ tags: new Map(tags), source, token, params, forceTrailing });
}

/**
 * Prefixes a tag section onto an already-built P10 line, leaving a line that
 * already carries tags untouched.
 *
 * That last part is what preserves an origin server's `@time=` end to end: a
 * relayed message must keep the timestamp of where it was sent, not acquire a
 * new one at every hop.
 */
export function withTags(line: string, tags: ReadonlyMap<string, string>): string {
  if (tags.size === 0 || line.startsWith('@')) return line;
  return `@${formatTagString(tags)} ${line}`;
}

// ------------------------------------------------------------------ IP coding

/** Placeholder sent to peers that did not advertise IPv6 support. */
export const IPV4_UNKNOWN = 'AAAAAA';

/**
 * P10 encodes client IPs in its own base64 alphabet.
 *
 * IPv4 is the 32-bit address in 6 digits. IPv6 is 8 groups of 3 digits, with
 * the longest run of zero groups replaced by a single `_` — for example
 * `1:2::3` becomes `AABAAC_AAD`. Both formats are as documented for Nefarious;
 * an earlier version of this file used a made-up 22-digit form that no other
 * implementation would understand.
 *
 * A server must substitute `AAAAAA` for an IPv6 address when sending to a peer
 * that did not advertise the `6` flag, which is what `ipv6Supported` is for.
 */
export function encodeIp(ip: string, ipv6Supported = true): string {
  if (ip.includes(':')) {
    if (!ipv6Supported) return IPV4_UNKNOWN;
    const groups = ipv6Groups(ip);
    return groups === undefined ? IPV4_UNKNOWN : encodeIpv6Groups(groups);
  }

  const octets = ip.split('.');
  if (octets.length !== 4) return encodeNumeric(0, 6);

  let value = 0;
  for (const octet of octets) {
    const n = Number(octet);
    if (!Number.isInteger(n) || n < 0 || n > 255) return encodeNumeric(0, 6);
    value = value * 256 + n;
  }
  return encodeNumeric(value, 6);
}

export function decodeIp(encoded: string): string {
  // An IPv4 address is exactly 6 digits with no separator; anything containing
  // '_' or of another length is the IPv6 form.
  if (encoded.length === 6 && !encoded.includes('_')) {
    const value = decodeNumeric(encoded);
    return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
  }

  return decodeIpv6(encoded);
}

/** Splits an IPv6 address into its 8 numeric groups, expanding `::`. */
function ipv6Groups(ip: string): number[] | undefined {
  const [head, tail] = ip.split('::') as [string, string | undefined];
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');

  if (tail === undefined && headParts.length !== 8) return undefined;
  const fill = 8 - headParts.length - tailParts.length;
  if (fill < 0) return undefined;

  const parts = [
    ...headParts,
    ...Array<string>(tail === undefined ? 0 : fill).fill('0'),
    ...tailParts,
  ];
  if (parts.length !== 8) return undefined;

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function encodeIpv6Groups(groups: readonly number[]): string {
  // Find the longest run of zero groups; it is replaced by a single '_'.
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;

  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === 0) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      const length = i - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
      start = -1;
    }
  }

  let out = '';
  for (let i = 0; i < groups.length; i++) {
    if (bestLength > 1 && i === bestStart) {
      out += '_';
      i += bestLength - 1;
      continue;
    }
    out += encodeNumeric(groups[i]!, 3);
  }
  return out;
}

function decodeIpv6(encoded: string): string {
  const chunks = encoded.split('_');
  const head: number[] = [];
  const tail: number[] = [];

  const readGroups = (text: string, into: number[]): boolean => {
    for (let i = 0; i < text.length; i += 3) {
      const digits = text.slice(i, i + 3);
      if (digits.length !== 3) return false;
      into.push(decodeNumeric(digits));
    }
    return true;
  };

  if (chunks.length === 1) {
    if (!readGroups(chunks[0]!, head)) return '0.0.0.0';
  } else {
    if (!readGroups(chunks[0]!, head)) return '0.0.0.0';
    if (!readGroups(chunks.slice(1).join(''), tail)) return '0.0.0.0';
  }

  const groups = [
    ...head,
    ...Array<number>(Math.max(0, 8 - head.length - tail.length)).fill(0),
    ...tail,
  ];
  if (groups.length !== 8) return '0.0.0.0';

  return groups.map((group) => group.toString(16)).join(':');
}

// -------------------------------------------------------------- burst members

export interface BurstMember {
  numnick: string;
  modes: string;
}

/**
 * BURST member lists are run-length compressed: `AAAAA:o,AAAAB` means *both*
 * are ops, because a `:modes` suffix applies to that member and every member
 * after it until the next suffix. Reading it as "only the first is an op" is
 * the classic way to desync a burst, so both directions are implemented here
 * and covered by tests.
 */
export function parseBurstMembers(list: string): BurstMember[] {
  const members: BurstMember[] = [];
  let current = '';

  for (const entry of list.split(',')) {
    if (entry === '') continue;
    const colon = entry.indexOf(':');
    if (colon === -1) {
      members.push({ numnick: entry, modes: current });
    } else {
      current = entry.slice(colon + 1);
      members.push({ numnick: entry.slice(0, colon), modes: current });
    }
  }

  return members;
}

export function formatBurstMembers(members: readonly BurstMember[]): string {
  const parts: string[] = [];
  let current = '';

  for (const member of members) {
    if (member.modes === current) {
      parts.push(member.numnick);
      continue;
    }
    current = member.modes;
    // An empty suffix is still emitted (`AAAAB:`) when the run was non-empty —
    // dropping it would silently give this member the previous member's modes.
    parts.push(`${member.numnick}:${current}`);
  }

  return parts.join(',');
}

/** Seconds, the unit every P10 timestamp uses. */
export function toP10Time(ms: number): string {
  return String(Math.floor(ms / 1000));
}

export function fromP10Time(seconds: string | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  const value = Number.parseInt(seconds, 10);
  return Number.isFinite(value) ? value * 1000 : undefined;
}
