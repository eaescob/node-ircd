import { fold } from './casemap.ts';

/**
 * Mode handling, following ircu2's mode set.
 *
 * Channel modes fall into the four ISUPPORT CHANMODES classes:
 *   A - list modes, always take a parameter, queried when given none  (b)
 *   B - take a parameter when both set and unset                      (k)
 *   C - take a parameter only when set                                (l)
 *   D - never take a parameter                    (i m n p s t r D u)
 *
 * Prefix modes (o, v) take a nick parameter in both directions and are tracked
 * per-member rather than on the channel.
 */

export const CHANNEL_LIST_MODES = 'b';
export const CHANNEL_PARAM_MODES = 'k';
export const CHANNEL_PARAM_SET_MODES = 'l';
export const CHANNEL_FLAG_MODES = 'imnpstrDu';
export const CHANNEL_PREFIX_MODES = 'ov';

/** ISUPPORT PREFIX=(ov)@+ — order is most-privileged first. */
export const PREFIX_MODES = 'ov';
export const PREFIX_CHARS = '@+';

export const USER_MODES = 'iwsodgkrxOh';
/** Modes a user may never set on itself; only the server or services grant these. */
export const USER_MODES_RESTRICTED = 'okrxh';

/**
 * User modes that carry a parameter when set.
 *
 * `+h` is the ircu-lineage (asuka/Nefarious) mechanism for a changed
 * ident@host — the same thing IRCv3 calls `chghost`. `-h` takes no parameter;
 * it reverts to the real ident and host.
 */
export const USER_PARAM_ON_SET_MODES = 'h';

/**
 * The order parameterized user modes must appear in within a NICK
 * introduction, per P10. It is mandated rather than conventional: an
 * implementation that supports `+r` but not `+h` relies on the account name
 * coming first, so reordering silently corrupts it.
 *
 * `f`, `C` and `c` (fakehost, cloaked host, cloaked IP) are listed so their
 * parameters are consumed in the right place even though nothing sets them
 * here yet — skipping them would misalign every parameter after.
 */
export const USER_MODE_PARAM_ORDER = 'rhfCc';

export const CHANMODES_TOKEN = `${CHANNEL_LIST_MODES},${CHANNEL_PARAM_MODES},${CHANNEL_PARAM_SET_MODES},${CHANNEL_FLAG_MODES}`;

export interface ModeChange {
  adding: boolean;
  mode: string;
  param?: string | undefined;
}

export interface ModeParseResult {
  changes: ModeChange[];
  /** Modes that took no known form, reported as ERR_UNKNOWNMODE by the caller. */
  unknown: string[];
  /** List modes given with no parameter, e.g. plain `MODE #chan b` — a query. */
  queries: string[];
}

export interface ChannelModeSpec {
  list: string;
  param: string;
  paramOnSet: string;
  flag: string;
  prefix: string;
}

export const DEFAULT_CHANNEL_MODE_SPEC: ChannelModeSpec = {
  list: CHANNEL_LIST_MODES,
  param: CHANNEL_PARAM_MODES,
  paramOnSet: CHANNEL_PARAM_SET_MODES,
  flag: CHANNEL_FLAG_MODES,
  prefix: CHANNEL_PREFIX_MODES,
};

/**
 * Splits a mode string plus its parameter list into individual changes.
 *
 * `limit` caps how many parameter-taking changes are honoured, matching the
 * MODES= ISUPPORT token; extra changes are dropped rather than errored, which
 * is what ircu2 does.
 */
export function parseChannelModes(
  modeString: string,
  params: readonly string[],
  spec: ChannelModeSpec = DEFAULT_CHANNEL_MODE_SPEC,
  limit = Number.POSITIVE_INFINITY,
): ModeParseResult {
  const changes: ModeChange[] = [];
  const unknown: string[] = [];
  const queries: string[] = [];

  let adding = true;
  let paramIndex = 0;
  let paramChanges = 0;

  for (const mode of modeString) {
    if (mode === '+') {
      adding = true;
      continue;
    }
    if (mode === '-') {
      adding = false;
      continue;
    }

    const takesParamAlways = spec.list.includes(mode) || spec.param.includes(mode) || spec.prefix.includes(mode);
    const takesParamOnSet = spec.paramOnSet.includes(mode);

    if (takesParamAlways || (takesParamOnSet && adding)) {
      const param = params[paramIndex];
      if (param === undefined) {
        // A list mode with no parameter is a query (MODE #chan b); anything
        // else with a missing parameter is simply ignored.
        if (spec.list.includes(mode)) queries.push(mode);
        continue;
      }
      paramIndex++;
      if (paramChanges >= limit) continue;
      paramChanges++;
      changes.push({ adding, mode, param });
      continue;
    }

    if (takesParamOnSet && !adding) {
      changes.push({ adding, mode, param: undefined });
      continue;
    }

    if (spec.flag.includes(mode)) {
      changes.push({ adding, mode, param: undefined });
      continue;
    }

    unknown.push(mode);
  }

  return { changes, unknown, queries };
}

/**
 * Parses a user mode string, consuming `params` for modes that take one.
 *
 * Callers with no parameters (a client sending `MODE nick +i-w`) can omit
 * `params` entirely; a parameterized mode with nothing to consume is dropped
 * rather than applied with an undefined value.
 */
export function parseUserModes(modeString: string, params: readonly string[] = []): ModeParseResult {
  const changes: ModeChange[] = [];
  const unknown: string[] = [];
  let adding = true;
  let paramIndex = 0;

  for (const mode of modeString) {
    if (mode === '+') {
      adding = true;
      continue;
    }
    if (mode === '-') {
      adding = false;
      continue;
    }
    if (!USER_MODES.includes(mode)) {
      unknown.push(mode);
      continue;
    }

    if (adding && USER_PARAM_ON_SET_MODES.includes(mode)) {
      const param = params[paramIndex];
      if (param === undefined) continue;
      paramIndex++;
      changes.push({ adding, mode, param });
      continue;
    }

    changes.push({ adding, mode, param: undefined });
  }

  return { changes, unknown, queries: [] };
}

/**
 * Renders applied changes back into the compact form clients expect
 * (`+ov-b nick nick mask`), collapsing runs of the same direction.
 */
export function formatModeChanges(changes: readonly ModeChange[]): { modes: string; params: string[] } {
  let modes = '';
  const params: string[] = [];
  let direction: boolean | undefined;

  for (const change of changes) {
    if (direction !== change.adding) {
      modes += change.adding ? '+' : '-';
      direction = change.adding;
    }
    modes += change.mode;
    if (change.param !== undefined) params.push(change.param);
  }

  return { modes, params };
}

/**
 * Converts an IRC mask (`nick!user@host`, with `*` and `?` wildcards) into a
 * matcher. Masks are rfc1459-folded on both sides so `NICK!*@*` matches `nick`.
 */
export function maskToRegExp(mask: string): RegExp {
  const escaped = fold(mask).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`);
}

export interface MaskTarget {
  nick: string;
  user: string;
  host: string;
  account?: string | undefined;
}

/**
 * Matches a ban entry against a user.
 *
 * Extbans (IRCv3 `account-extban`) are supported for `$a` — `$a` matches any
 * authenticated user, `$a:mask` matches an account name, and a leading `~`
 * negates. Everything else is treated as an ordinary nick!user@host mask.
 */
export function matchesMask(mask: string, target: MaskTarget): boolean {
  if (mask.startsWith('$') || mask.startsWith('~$')) {
    const negated = mask.startsWith('~');
    const body = negated ? mask.slice(2) : mask.slice(1);
    const result = matchExtban(body, target);
    return negated ? !result : result;
  }

  const normalized = normalizeMask(mask);
  return maskToRegExp(normalized).test(fold(`${target.nick}!${target.user}@${target.host}`));
}

function matchExtban(body: string, target: MaskTarget): boolean {
  const colon = body.indexOf(':');
  const letter = colon === -1 ? body : body.slice(0, colon);
  const arg = colon === -1 ? undefined : body.slice(colon + 1);

  if (letter !== 'a') return false; // only $a is implemented
  if (arg === undefined || arg === '') return target.account !== undefined;
  if (target.account === undefined) return false;
  return maskToRegExp(arg).test(fold(target.account));
}

/** Expands the shorthands clients send: `nick` -> `nick!*@*`, `user@host` -> `*!user@host`. */
export function normalizeMask(mask: string): string {
  if (mask.includes('!')) {
    return mask.includes('@') ? mask : `${mask}@*`;
  }
  if (mask.includes('@')) return `*!${mask}`;
  return `${mask}!*@*`;
}
