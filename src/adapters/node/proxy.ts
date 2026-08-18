import type { IncomingHttpHeaders } from 'node:http';
import { normalizeIp } from './socket.ts';

/**
 * Resolving the real client IP behind a proxy.
 *
 * This matters more than it looks: bans, throttling and WHOIS all key on the
 * client IP, and behind Cloudflare every connection appears to come from a
 * Cloudflare edge address. Headers are only honoured when the *immediate* peer
 * is in the configured trusted list, so a direct client cannot spoof its own
 * address by sending X-Forwarded-For.
 */

interface ParsedIp {
  value: bigint;
  bits: number;
}

function parseIp(address: string): ParsedIp | undefined {
  const ip = normalizeIp(address.trim());

  if (ip.includes('.') && !ip.includes(':')) {
    const octets = ip.split('.');
    if (octets.length !== 4) return undefined;
    let value = 0n;
    for (const octet of octets) {
      const n = Number(octet);
      if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
      value = (value << 8n) | BigInt(n);
    }
    return { value, bits: 32 };
  }

  if (!ip.includes(':')) return undefined;

  const [head, tail] = ip.split('::') as [string, string | undefined];
  const headGroups = head === '' ? [] : head.split(':');
  const tailGroups = tail === undefined || tail === '' ? [] : tail.split(':');

  if (tail === undefined && headGroups.length !== 8) return undefined;
  const fill = 8 - headGroups.length - tailGroups.length;
  if (fill < 0) return undefined;

  const groups = [...headGroups, ...Array<string>(tail === undefined ? 0 : fill).fill('0'), ...tailGroups];
  if (groups.length !== 8) return undefined;

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return { value, bits: 128 };
}

/** Matches an IP against a list of plain addresses and CIDR ranges. */
export function matchesAny(address: string, patterns: readonly string[]): boolean {
  const ip = parseIp(address);
  if (!ip) return false;

  for (const pattern of patterns) {
    const slash = pattern.indexOf('/');
    const base = parseIp(slash === -1 ? pattern : pattern.slice(0, slash));
    if (!base || base.bits !== ip.bits) continue;

    if (slash === -1) {
      if (base.value === ip.value) return true;
      continue;
    }

    const prefix = Number(pattern.slice(slash + 1));
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > base.bits) continue;

    const shift = BigInt(base.bits - prefix);
    if (base.value >> shift === ip.value >> shift) return true;
  }

  return false;
}

/**
 * The client IP to attribute this connection to.
 *
 * Cloudflare's CF-Connecting-IP is preferred over X-Forwarded-For because it is
 * a single value the edge sets itself, whereas XFF is a client-appendable list.
 * From XFF we take the *last* entry, which is the address the trusted proxy
 * observed — earlier entries may have been forged by the client.
 */
export function resolveClientIp(
  headers: IncomingHttpHeaders,
  peerIp: string,
  trustedProxies: readonly string[],
): string {
  if (trustedProxies.length === 0 || !matchesAny(peerIp, trustedProxies)) return peerIp;

  const cfIp = headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim() !== '') return normalizeIp(cfIp.trim());

  const forwarded = headers['x-forwarded-for'];
  const chain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  if (typeof chain === 'string') {
    const entries = chain.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    const last = entries.at(-1);
    if (last !== undefined) return normalizeIp(last);
  }

  return peerIp;
}

/** True when the edge terminated TLS for us. */
export function resolveSecure(headers: IncomingHttpHeaders, peerIp: string, trustedProxies: readonly string[]): boolean {
  if (trustedProxies.length === 0 || !matchesAny(peerIp, trustedProxies)) return false;
  const proto = headers['x-forwarded-proto'];
  const value = Array.isArray(proto) ? proto[0] : proto;
  return typeof value === 'string' && value.split(',')[0]?.trim() === 'https';
}
