/**
 * ircu2 uses RFC 1459 casemapping, where the "national" characters are treated
 * as case variants of each other:
 *
 *   [ \ ] ~   fold to   { | } ^
 *
 * (Strict RFC 1459 folds `~` to `^`; RFC 2812's "ascii" and "strict-rfc1459"
 * differ here. ircu2 advertises CASEMAPPING=rfc1459 and includes `~`.)
 *
 * Every nick and channel lookup goes through `fold()`, and all state maps are
 * keyed on the folded form, so `#Foo[bar]` and `#foo{BAR}` are the same channel.
 */

const FOLD_TABLE: string[] = new Array(128);
for (let i = 0; i < 128; i++) FOLD_TABLE[i] = String.fromCharCode(i);
for (let c = 0x41; c <= 0x5a; c++) FOLD_TABLE[c] = String.fromCharCode(c + 0x20); // A-Z -> a-z
FOLD_TABLE[0x5b] = '{'; // [
FOLD_TABLE[0x5c] = '|'; // \
FOLD_TABLE[0x5d] = '}'; // ]
FOLD_TABLE[0x7e] = '^'; // ~

/** Lowercases a nick or channel name under rfc1459 rules. */
export function fold(name: string): string {
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    out += code < 128 ? FOLD_TABLE[code]! : name[i]!;
  }
  return out;
}

export function equalNames(a: string, b: string): boolean {
  return a.length === b.length && fold(a) === fold(b);
}

/**
 * A Map keyed by rfc1459-folded names that remembers the original casing of the
 * key it was first inserted with. Used for nicks and channels alike.
 */
export class CaseMap<V> {
  #entries = new Map<string, { key: string; value: V }>();

  get size(): number {
    return this.#entries.size;
  }

  get(name: string): V | undefined {
    return this.#entries.get(fold(name))?.value;
  }

  has(name: string): boolean {
    return this.#entries.has(fold(name));
  }

  set(name: string, value: V): this {
    const folded = fold(name);
    const existing = this.#entries.get(folded);
    // Preserve the display casing established at first insert, matching how a
    // channel keeps the capitalization of whoever created it.
    this.#entries.set(folded, { key: existing?.key ?? name, value });
    return this;
  }

  delete(name: string): boolean {
    return this.#entries.delete(fold(name));
  }

  clear(): void {
    this.#entries.clear();
  }

  /** The name as originally cased, or undefined if absent. */
  displayName(name: string): string | undefined {
    return this.#entries.get(fold(name))?.key;
  }

  *keys(): IterableIterator<string> {
    for (const entry of this.#entries.values()) yield entry.key;
  }

  *values(): IterableIterator<V> {
    for (const entry of this.#entries.values()) yield entry.value;
  }

  *entries(): IterableIterator<[string, V]> {
    for (const entry of this.#entries.values()) yield [entry.key, entry.value];
  }

  [Symbol.iterator](): IterableIterator<[string, V]> {
    return this.entries();
  }
}

/**
 * ircu2 nick rules: first character a letter or "special", remainder letters,
 * digits, specials or '-'. Specials are the same set the casemap folds.
 */
const NICK_FIRST = /^[A-Za-z[\]\\`_^{|}]$/;
const NICK_REST = /^[A-Za-z0-9[\]\\`_^{|}-]*$/;

export function isValidNick(nick: string, maxLength: number): boolean {
  if (nick.length === 0 || nick.length > maxLength) return false;
  if (!NICK_FIRST.test(nick[0]!)) return false;
  return NICK_REST.test(nick.slice(1));
}

export const CHANNEL_PREFIXES = '#&';

export function isChannelName(name: string): boolean {
  return name.length > 0 && CHANNEL_PREFIXES.includes(name[0]!);
}

/** Channel names may not contain space, comma, control-G or NUL. */
export function isValidChannel(name: string, maxLength: number): boolean {
  if (!isChannelName(name) || name.length > maxLength) return false;
  return !/[\0\x07 ,:]/.test(name.slice(1));
}
