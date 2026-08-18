/**
 * IRC message parsing and serialization, IRCv3 message-tags aware.
 *
 *   [@tag=value;tag2] [:prefix] COMMAND [params...] [:trailing]
 *
 * The two size limits are counted separately, per the message-tags spec: the
 * message proper (prefix through trailing, including CRLF) is capped at 512
 * bytes, and the tag section (including the leading '@' and the separating
 * space) at 8191. Sizes are measured in *bytes*, not UTF-16 code units, so a
 * message full of multi-byte characters truncates where a real server would.
 */

export const MAX_MESSAGE_BYTES = 512;
export const MAX_TAG_BYTES = 8191;

export interface Message {
  tags: Map<string, string>;
  /** Source of the message; `undefined` for client->server messages. */
  prefix?: string | undefined;
  command: string;
  params: string[];
  /**
   * Emit the final parameter as a trailing parameter (`:text`) even when it
   * contains no space. Numeric replies always do this — `366 nick #chan :End of
   * /NAMES list.` is universal, and a client that splits on ' ' before checking
   * for ':' will mis-handle `319 alice bob #test` where it expects `:#test`.
   */
  forceTrailing?: boolean | undefined;
}

const encoder = new TextEncoder();

export function byteLength(s: string): number {
  return encoder.encode(s).length;
}

/**
 * Tag values escape as \: \s \\ \r \n. Per spec, a lone trailing backslash is
 * dropped and an unrecognized escape yields the character itself.
 */
export function unescapeTagValue(value: string): string {
  if (!value.includes('\\')) return value;

  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) break; // lone trailing backslash is dropped
    i++;
    switch (next) {
      case ':':
        out += ';';
        break;
      case 's':
        out += ' ';
        break;
      case '\\':
        out += '\\';
        break;
      case 'r':
        out += '\r';
        break;
      case 'n':
        out += '\n';
        break;
      default:
        out += next;
    }
  }
  return out;
}

export function escapeTagValue(value: string): string {
  let out = '';
  for (const ch of value) {
    switch (ch) {
      case ';':
        out += '\\:';
        break;
      case ' ':
        out += '\\s';
        break;
      case '\\':
        out += '\\\\';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\n':
        out += '\\n';
        break;
      default:
        out += ch;
    }
  }
  return out;
}

/**
 * Client-only tags are prefixed with `+`. The prefix is the trust boundary: it
 * marks data the client supplied, which a server relays verbatim but must never
 * treat as verified — unlike `account` or `msgid`, which the server asserts.
 */
export const CLIENT_TAG_PREFIX = '+';

/**
 * A client may send at most 4094 bytes of tag data, and a server may add at
 * most 4094 of its own; together with delimiters that is the 8191-byte tag
 * section. Enforcing the client half separately is what stops a client from
 * crowding out the server's own tags.
 */
export const MAX_CLIENT_TAG_BYTES = 4094;

/**
 * Extracts the client-only tags from a received message, dropping any that
 * would exceed the client budget.
 */
export function clientOnlyTags(
  tags: ReadonlyMap<string, string>,
  deny: ClientTagPolicy = ALLOW_ALL_CLIENT_TAGS,
): Map<string, string> {
  const out = new Map<string, string>();
  let used = 0;

  for (const [key, value] of tags) {
    if (!key.startsWith(CLIENT_TAG_PREFIX)) continue;
    if (!deny.allows(key.slice(1))) continue;
    const cost = key.length + (value === '' ? 0 : escapeTagValue(value).length + 1) + 1;
    if (used + cost > MAX_CLIENT_TAG_BYTES) continue;
    used += cost;
    out.set(key, value);
  }

  return out;
}

/**
 * Which client-only tags this server will relay, from the CLIENTTAGDENY list.
 *
 * The token's syntax is inverted in a way that is easy to misread: a bare `*`
 * denies everything, and `*` followed by `-name` entries denies everything
 * *except* those names. Anything else is a plain deny list.
 */
export interface ClientTagPolicy {
  allows(name: string): boolean;
}

export const ALLOW_ALL_CLIENT_TAGS: ClientTagPolicy = { allows: () => true };

export function clientTagPolicy(deny: readonly string[]): ClientTagPolicy {
  if (deny.length === 0) return ALLOW_ALL_CLIENT_TAGS;

  const denyAll = deny.includes('*');
  const exceptions = new Set(
    deny.filter((entry) => entry.startsWith('-')).map((entry) => entry.slice(1).toLowerCase()),
  );
  const denied = new Set(
    deny.filter((entry) => entry !== '*' && !entry.startsWith('-')).map((entry) => entry.toLowerCase()),
  );

  return {
    allows(name: string): boolean {
      const key = name.toLowerCase();
      if (denyAll) return exceptions.has(key);
      return !denied.has(key);
    },
  };
}

/** The CLIENTTAGDENY ISUPPORT value: the configured entries, comma-separated. */
export function clientTagDenyToken(deny: readonly string[]): string {
  return deny.join(',');
}

/** Renders a tag map as `k=v;k2=v2`, without the leading `@`. */
export function formatTagString(tags: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  for (const [key, value] of tags) {
    parts.push(value === '' ? key : `${key}=${escapeTagValue(value)}`);
  }
  return parts.join(';');
}

/** Inverse of `formatTagString`. */
export function parseTagString(text: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const item of text.split(';')) {
    if (item === '') continue;
    const eq = item.indexOf('=');
    const key = eq === -1 ? item : item.slice(0, eq);
    if (key === '') continue;
    tags.set(key, eq === -1 ? '' : unescapeTagValue(item.slice(eq + 1)));
  }
  return tags;
}

export class ParseError extends Error {}

/**
 * Parses a single line (without CRLF). Returns `undefined` for an empty or
 * whitespace-only line, which servers must ignore rather than error on.
 */
export function parseMessage(line: string): Message | undefined {
  // Defensive: a stray CR/LF inside the line would corrupt anything we echo back.
  let rest = line.replace(/[\r\n]/g, '');

  const tags = new Map<string, string>();

  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    const tagPart = space === -1 ? rest.slice(1) : rest.slice(1, space);
    rest = space === -1 ? '' : rest.slice(space + 1);

    for (const item of tagPart.split(';')) {
      if (item === '') continue;
      const eq = item.indexOf('=');
      const key = eq === -1 ? item : item.slice(0, eq);
      if (key === '') continue;
      // A tag with no '=' and a tag with an empty value are both the empty string.
      const value = eq === -1 ? '' : unescapeTagValue(item.slice(eq + 1));
      tags.set(key, value);
    }
  }

  rest = rest.replace(/^ +/, '');

  let prefix: string | undefined;
  if (rest.startsWith(':')) {
    const space = rest.indexOf(' ');
    if (space === -1) return undefined; // a prefix with no command is not a message
    prefix = rest.slice(1, space);
    rest = rest.slice(space + 1).replace(/^ +/, '');
  }

  if (rest === '') return undefined;

  const params: string[] = [];
  let command: string | undefined;

  while (rest.length > 0) {
    if (rest.startsWith(':')) {
      params.push(rest.slice(1));
      break;
    }
    const space = rest.indexOf(' ');
    const token = space === -1 ? rest : rest.slice(0, space);
    rest = space === -1 ? '' : rest.slice(space + 1).replace(/^ +/, '');

    if (command === undefined) command = token;
    else params.push(token);
  }

  if (command === undefined) return undefined;

  return { tags, prefix, command: command.toUpperCase(), params };
}

/**
 * Serializes to a wire line without the trailing CRLF.
 *
 * The final parameter is emitted with a leading ':' when it is empty, contains a
 * space, or starts with ':' — otherwise it is written bare, which is what real
 * servers do and what byte-comparing tests expect.
 */
export function serializeMessage(msg: Message): string {
  let out = '';

  if (msg.tags.size > 0) {
    const parts: string[] = [];
    for (const [key, value] of msg.tags) {
      parts.push(value === '' ? key : `${key}=${escapeTagValue(value)}`);
    }
    let tagSection = `@${parts.join(';')}`;
    if (byteLength(tagSection) > MAX_TAG_BYTES) {
      tagSection = truncateToBytes(tagSection, MAX_TAG_BYTES);
    }
    out += `${tagSection} `;
  }

  if (msg.prefix !== undefined) out += `:${msg.prefix} `;
  out += msg.command;

  for (let i = 0; i < msg.params.length; i++) {
    const param = msg.params[i]!;
    const isLast = i === msg.params.length - 1;
    if (isLast && (msg.forceTrailing || param === '' || param.includes(' ') || param.startsWith(':'))) {
      out += ` :${param}`;
    } else {
      out += ` ${param}`;
    }
  }

  return clampMessageBytes(out);
}

/**
 * Enforces the 512-byte limit on the message proper while leaving the tag
 * section untouched (it has its own, much larger, budget). Two bytes are
 * reserved for the CRLF the transport appends.
 */
export function clampMessageBytes(line: string): string {
  let tagSection = '';
  let body = line;

  if (line.startsWith('@')) {
    const space = line.indexOf(' ');
    if (space !== -1) {
      tagSection = line.slice(0, space + 1);
      body = line.slice(space + 1);
    }
  }

  if (byteLength(body) <= MAX_MESSAGE_BYTES - 2) return line;
  return tagSection + truncateToBytes(body, MAX_MESSAGE_BYTES - 2);
}

/**
 * Truncates to at most `max` bytes without splitting a UTF-8 sequence, so the
 * result is always valid UTF-8 even when the cut lands mid-character.
 */
export function truncateToBytes(s: string, max: number): string {
  if (byteLength(s) <= max) return s;

  const bytes = encoder.encode(s);
  let end = max;
  // Walk back off any continuation byte (0b10xxxxxx) to a sequence boundary.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;

  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Convenience builder so call sites are not littered with `new Map()`. */
export function message(
  command: string,
  params: string[] = [],
  opts: { prefix?: string; tags?: Map<string, string>; forceTrailing?: boolean } = {},
): Message {
  return {
    tags: opts.tags ?? new Map(),
    prefix: opts.prefix,
    command,
    params,
    forceTrailing: opts.forceTrailing,
  };
}
