/**
 * IRCv3 capability registry.
 *
 * Note on the requested list: `websocket` is *not* a capability token — it is
 * the WebSocket transport binding, delivered by the WS listener rather than by
 * CAP. And "message-ids" is the spec name for the `msgid` capability. Both are
 * handled correctly here rather than advertised as bogus tokens.
 *
 * Nothing is listed here that is not actually implemented. `batch` and
 * `labeled-response` in particular are deliberately absent: advertising them
 * would promise behaviour (BATCH envelopes, echoed `label` tags) that clients
 * would then wait for and never receive.
 */

export const Cap = {
  ACCOUNT_NOTIFY: 'account-notify',
  ACCOUNT_TAG: 'account-tag',
  ACCOUNT_EXTBAN: 'account-extban',
  AWAY_NOTIFY: 'away-notify',
  CAP_NOTIFY: 'cap-notify',
  CHGHOST: 'chghost',
  EXTENDED_JOIN: 'extended-join',
  INVITE_NOTIFY: 'invite-notify',
  MESSAGE_TAGS: 'message-tags',
  MSGID: 'msgid',
  MULTI_PREFIX: 'multi-prefix',
  SASL: 'sasl',
  SERVER_TIME: 'server-time',
  SETNAME: 'setname',
  STS: 'sts',
  USERHOST_IN_NAMES: 'userhost-in-names',
} as const;

export type CapName = (typeof Cap)[keyof typeof Cap];

export interface CapContext {
  /** True when the requesting connection is itself over TLS. */
  secure: boolean;
  /** SASL is only advertised when cservice-api is configured. */
  saslEnabled: boolean;
  saslMechanisms: readonly string[];
  sts?: { port: number; duration: number; preload: boolean } | undefined;
  disabled: ReadonlySet<string>;
}

export interface CapabilityDef {
  name: string;
  /** CAP 302 value. Returning undefined advertises the bare token. */
  value?: (ctx: CapContext) => string | undefined;
  /** Advertise this capability at all? */
  available?: (ctx: CapContext) => boolean;
}

const DEFINITIONS: CapabilityDef[] = [
  { name: Cap.ACCOUNT_NOTIFY },
  { name: Cap.ACCOUNT_TAG },
  { name: Cap.ACCOUNT_EXTBAN, value: () => 'a' },
  { name: Cap.AWAY_NOTIFY },
  { name: Cap.CAP_NOTIFY },
  { name: Cap.CHGHOST },
  { name: Cap.EXTENDED_JOIN },
  { name: Cap.INVITE_NOTIFY },
  { name: Cap.MESSAGE_TAGS },
  { name: Cap.MSGID },
  { name: Cap.MULTI_PREFIX },
  { name: Cap.SERVER_TIME },
  { name: Cap.SETNAME },
  { name: Cap.USERHOST_IN_NAMES },
  {
    name: Cap.SASL,
    available: (ctx) => ctx.saslEnabled,
    value: (ctx) => ctx.saslMechanisms.join(','),
  },
  {
    name: Cap.STS,
    // The STS spec forbids advertising `duration` over a plaintext connection:
    // a MITM could otherwise pin a bogus policy. Over plaintext we advertise
    // only the port to upgrade to.
    available: (ctx) => ctx.sts !== undefined,
    value: (ctx) => {
      if (!ctx.sts) return undefined;
      if (!ctx.secure) return `port=${ctx.sts.port}`;
      const parts = [`duration=${ctx.sts.duration}`];
      if (ctx.sts.preload) parts.push('preload');
      return parts.join(',');
    },
  },
];

const BY_NAME = new Map(DEFINITIONS.map((def) => [def.name, def]));

export function isKnownCap(name: string): boolean {
  return BY_NAME.has(name);
}

/** Capabilities available to this connection, as `name` or `name=value` tokens. */
export function advertisedCaps(ctx: CapContext, withValues: boolean): string[] {
  const tokens: string[] = [];

  for (const def of DEFINITIONS) {
    if (ctx.disabled.has(def.name)) continue;
    if (def.available && !def.available(ctx)) continue;

    if (!withValues) {
      tokens.push(def.name);
      continue;
    }
    const value = def.value?.(ctx);
    tokens.push(value === undefined || value === '' ? def.name : `${def.name}=${value}`);
  }

  return tokens;
}

export function isAvailable(name: string, ctx: CapContext): boolean {
  const def = BY_NAME.get(name);
  if (!def) return false;
  if (ctx.disabled.has(name)) return false;
  return def.available ? def.available(ctx) : true;
}

/**
 * CAP LS/LIST responses are split across multiple lines with a `*` continuation
 * parameter when they would exceed the message limit. 400 bytes leaves ample
 * room for the `:server CAP nick LS * :` envelope inside the 512-byte cap.
 */
export function chunkCapTokens(tokens: readonly string[], budget = 400): string[][] {
  const lines: string[][] = [];
  let current: string[] = [];
  let length = 0;

  for (const token of tokens) {
    const cost = token.length + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && length + cost > budget) {
      lines.push(current);
      current = [];
      length = 0;
    }
    current.push(token);
    length += current.length > 1 ? token.length + 1 : token.length;
  }

  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [[]];
}
