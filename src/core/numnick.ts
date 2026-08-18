/**
 * P10 numnicks — the identity scheme ircu2 uses on the wire.
 *
 * Servers get 2 base64 characters (0..4095); clients get 3 more, allocated by
 * their own server (0..262143). A full client identifier is the concatenation:
 *
 *   AB          server 0 -> "AA", server 4095 -> "]]"
 *   ABAAA       client 0 on server "AB"
 *
 * The alphabet is *not* standard base64: it is A-Z a-z 0-9 [ ].
 *
 * Every local user gets a numnick from the moment it connects, even though
 * Phase 1 has no server links. Retrofitting identity after the fact is what
 * makes S2S painful, so the cost is paid up front.
 */

export const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789[]';

const VALUES = new Map<string, number>();
for (let i = 0; i < BASE64_ALPHABET.length; i++) VALUES.set(BASE64_ALPHABET[i]!, i);

export const SERVER_NUMERIC_LENGTH = 2;
export const CLIENT_NUMERIC_LENGTH = 3;
export const MAX_SERVER_NUMERIC = 64 ** SERVER_NUMERIC_LENGTH - 1; // 4095
export const MAX_CLIENT_NUMERIC = 64 ** CLIENT_NUMERIC_LENGTH - 1; // 262143

export class NumnickError extends Error {}

export function encodeNumeric(value: number, width: number): string {
  if (!Number.isInteger(value) || value < 0) {
    throw new NumnickError(`numeric must be a non-negative integer, got ${value}`);
  }
  if (value > 64 ** width - 1) {
    throw new NumnickError(`numeric ${value} does not fit in ${width} base64 characters`);
  }

  let out = '';
  let remaining = value;
  for (let i = 0; i < width; i++) {
    out = BASE64_ALPHABET[remaining % 64]! + out;
    remaining = Math.floor(remaining / 64);
  }
  return out;
}

export function decodeNumeric(text: string): number {
  let value = 0;
  for (const ch of text) {
    const digit = VALUES.get(ch);
    if (digit === undefined) {
      throw new NumnickError(`invalid P10 base64 character ${JSON.stringify(ch)} in ${JSON.stringify(text)}`);
    }
    value = value * 64 + digit;
  }
  return value;
}

export function isValidNumnick(text: string): boolean {
  if (text.length !== SERVER_NUMERIC_LENGTH && text.length !== SERVER_NUMERIC_LENGTH + CLIENT_NUMERIC_LENGTH) {
    return false;
  }
  for (const ch of text) if (!VALUES.has(ch)) return false;
  return true;
}

export function serverNumeric(value: number): string {
  return encodeNumeric(value, SERVER_NUMERIC_LENGTH);
}

export function clientNumnick(server: string, clientIndex: number): string {
  if (server.length !== SERVER_NUMERIC_LENGTH) {
    throw new NumnickError(`server numeric must be ${SERVER_NUMERIC_LENGTH} characters, got ${JSON.stringify(server)}`);
  }
  return server + encodeNumeric(clientIndex, CLIENT_NUMERIC_LENGTH);
}

export function splitNumnick(numnick: string): { server: string; client: string } {
  if (numnick.length !== SERVER_NUMERIC_LENGTH + CLIENT_NUMERIC_LENGTH) {
    throw new NumnickError(`client numnick must be 5 characters, got ${JSON.stringify(numnick)}`);
  }
  return {
    server: numnick.slice(0, SERVER_NUMERIC_LENGTH),
    client: numnick.slice(SERVER_NUMERIC_LENGTH),
  };
}

/**
 * Hands out client numnicks for one server, reusing the slots of departed
 * clients. ircu2 delays reuse so that in-flight messages addressed to a dead
 * numnick are not delivered to its replacement; the same is done here by
 * draining freed slots in FIFO order only once the fresh range is exhausted.
 */
export class NumnickAllocator {
  readonly server: string;
  #next = 0;
  #freed: number[] = [];

  constructor(server: string) {
    if (server.length !== SERVER_NUMERIC_LENGTH || !isValidNumnick(server)) {
      throw new NumnickError(`invalid server numeric ${JSON.stringify(server)}`);
    }
    this.server = server;
  }

  allocate(): string {
    if (this.#next <= MAX_CLIENT_NUMERIC) {
      return clientNumnick(this.server, this.#next++);
    }
    const reused = this.#freed.shift();
    if (reused === undefined) {
      throw new NumnickError(`server ${this.server} has exhausted its ${MAX_CLIENT_NUMERIC + 1} client numnicks`);
    }
    return clientNumnick(this.server, reused);
  }

  release(numnick: string): void {
    const { server, client } = splitNumnick(numnick);
    if (server !== this.server) return;
    this.#freed.push(decodeNumeric(client));
  }

  get allocated(): number {
    return Math.min(this.#next, MAX_CLIENT_NUMERIC + 1) - this.#freed.length;
  }
}
