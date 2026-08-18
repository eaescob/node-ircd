import type { CserviceConfig } from '../../config/schema.ts';
import type { SaslContext, SaslProvider, SaslResult } from './provider.ts';

// Type-only, so nothing from node:crypto survives compilation. The *runtime*
// calls go through the global `crypto`, which Node, Workers and Vercel all
// provide; only the type names need a source, and `lib: DOM` would drag in the
// whole browser surface to get them.
import type { webcrypto } from 'node:crypto';

type CryptoKey = webcrypto.CryptoKey;
type JsonWebKey = webcrypto.JsonWebKey;

/**
 * SASL PLAIN against Undernet's cservice-api.
 *
 *   POST {baseUrl}{apiPrefix}/v1/login  { username, password }
 *     -> { access_token }                        authenticated
 *     -> { state_token }                         a second factor is required
 *   POST {baseUrl}{apiPrefix}/v1/authn/factor_verify  { state_token, otp }
 *     -> { access_token }
 *
 * SASL PLAIN has no round trip for a second factor, so the OTP is carried on
 * the end of the password field — the convention most networks use. A trailing
 * 6-digit TOTP or an `abcde-12345` backup code is split off and held back until
 * the API actually asks for it, so an account without 2FA whose password ends
 * in digits still authenticates.
 *
 * The returned JWT is verified locally against the API's JWKS, so steady-state
 * authentication costs no extra round trip.
 */
export class CserviceSaslProvider implements SaslProvider {
  readonly mechanisms = ['PLAIN'] as const;

  readonly #config: CserviceConfig;
  readonly #jwksUrl: string;
  readonly #fetch: typeof fetch;
  #jwks: { keys: Map<string, CryptoKey>; fetchedAt: number } | undefined;

  constructor(config: CserviceConfig, fetchImpl: typeof fetch = fetch) {
    this.#config = config;
    this.#fetch = fetchImpl;
    this.#jwksUrl = config.jwksUrl ?? new URL('/.well-known/jwks.json', config.baseUrl).toString();
  }

  get #v1(): string {
    return `${this.#config.baseUrl.replace(/\/$/, '')}${this.#config.apiPrefix}/v1`;
  }

  async authenticate(mechanism: string, payload: string, _ctx: SaslContext): Promise<SaslResult> {
    if (mechanism !== 'PLAIN') return { ok: false, reason: `unsupported mechanism ${mechanism}` };

    const credentials = parsePlain(payload);
    if (!credentials) return { ok: false, reason: 'malformed PLAIN payload' };

    const { authcid, password } = credentials;
    // cservice-api enforces 2..12 character usernames; reject early so a typo
    // does not look like a credential failure.
    if (authcid.length < 2 || authcid.length > 12) {
      return { ok: false, reason: 'invalid account name' };
    }

    try {
      // The password is tried whole first. cservice only returns a state token
      // when the password is *correct* and 2FA is on, so a user who appended an
      // OTP fails here and is retried below — and a user whose real password
      // merely ends in six digits succeeds here and is never split.
      let token = await this.#login(authcid, password);

      const { base, otp } = splitOtp(password);

      if (token.kind === 'denied' && otp !== undefined) {
        token = await this.#login(authcid, base);
      }

      if (token.kind === 'state') {
        if (otp === undefined) {
          return { ok: false, reason: 'account requires a second factor; append your OTP to your password' };
        }
        token = await this.#verifyFactor(token.stateToken, otp);
      }

      if (token.kind !== 'access') return { ok: false, reason: 'authentication failed' };

      const claims = await this.#verifyToken(token.accessToken);
      if (!claims) return { ok: false, reason: 'token verification failed' };

      const account = claims.username ?? authcid;

      return {
        ok: true,
        identity: {
          account,
          accountId: claims.userId,
          expiresAt: claims.exp,
          host: this.#hostFor(account, claims.host),
        },
      };
    } catch (cause) {
      return { ok: false, reason: `cservice-api unreachable: ${(cause as Error).message}` };
    }
  }

  async #login(username: string, password: string): Promise<TokenOutcome> {
    const response = await this.#post('/login', { username, password });
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    if (!response.ok) throw new Error(`login returned ${response.status}`);

    const body = (await response.json()) as Record<string, unknown>;
    if (typeof body['access_token'] === 'string') {
      return { kind: 'access', accessToken: body['access_token'] };
    }
    if (typeof body['state_token'] === 'string') {
      return { kind: 'state', stateToken: body['state_token'] };
    }
    return { kind: 'denied' };
  }

  async #verifyFactor(stateToken: string, otp: string): Promise<TokenOutcome> {
    const response = await this.#post('/authn/factor_verify', { state_token: stateToken, otp });
    if (!response.ok) return { kind: 'denied' };

    const body = (await response.json()) as Record<string, unknown>;
    return typeof body['access_token'] === 'string'
      ? { kind: 'access', accessToken: body['access_token'] }
      : { kind: 'denied' };
  }

  async #post(path: string, body: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.requestTimeoutMs);
    try {
      return await this.#fetch(`${this.#v1}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- JWT/JWKS

  async #keys(): Promise<Map<string, CryptoKey>> {
    const fresh = this.#jwks && Date.now() - this.#jwks.fetchedAt < this.#config.jwksCacheSeconds * 1000;
    if (fresh) return this.#jwks!.keys;

    const response = await this.#fetch(this.#jwksUrl, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`JWKS fetch returned ${response.status}`);

    const body = (await response.json()) as { keys?: JsonWebKey[] };
    const keys = new Map<string, CryptoKey>();

    for (const jwk of body.keys ?? []) {
      const kid = (jwk as { kid?: string }).kid;
      if (!kid || jwk.kty !== 'RSA') continue;
      const key = await crypto.subtle.importKey(
        'jwk',
        { ...jwk, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      keys.set(kid, key);
    }

    this.#jwks = { keys, fetchedAt: Date.now() };
    return keys;
  }

  /** Verifies the RS256 signature and expiry, returning the claims we care about. */
  async #verifyToken(token: string): Promise<JwtClaims | undefined> {
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

    const header = JSON.parse(decodeBase64Url(headerB64)) as { alg?: string; kid?: string };
    if (header.alg !== 'RS256' || !header.kid) return undefined;

    const key = (await this.#keys()).get(header.kid);
    if (!key) return undefined;

    const signature = base64UrlToBytes(signatureB64);
    const signed = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
    if (!valid) return undefined;

    const claims = JSON.parse(decodeBase64Url(payloadB64)) as Record<string, unknown>;
    const exp = typeof claims['exp'] === 'number' ? claims['exp'] : undefined;
    if (exp !== undefined && exp * 1000 <= Date.now()) return undefined;

    // cservice-api's documented claims are user_id, username, refresh_uuid,
    // scope and adm — there is no host today. `host`/`vhost` are read
    // opportunistically so that if the API grows one, it is honoured without a
    // code change and takes precedence over the local template.
    const host =
      typeof claims['host'] === 'string'
        ? claims['host']
        : typeof claims['vhost'] === 'string'
          ? claims['vhost']
          : undefined;

    return {
      username: typeof claims['username'] === 'string' ? claims['username'] : undefined,
      userId: typeof claims['user_id'] === 'number' ? claims['user_id'] : undefined,
      exp,
      host,
    };
  }

  /**
   * The host to cloak an authenticated user to.
   *
   * A host supplied by cservice-api wins; otherwise the configured template is
   * applied. Returning undefined leaves the user's real host in place.
   */
  #hostFor(account: string, fromClaims: string | undefined): string | undefined {
    if (fromClaims !== undefined && fromClaims !== '') return fromClaims;

    const template = this.#config.cloakTemplate;
    if (template === undefined) return undefined;

    // Account names are constrained by cservice to 2-12 characters, but strip
    // anything that would produce an invalid hostname regardless.
    const safe = account.replace(/[^A-Za-z0-9._-]/g, '');
    return safe === '' ? undefined : template.replace('{account}', safe);
  }
}

type TokenOutcome =
  | { kind: 'access'; accessToken: string }
  | { kind: 'state'; stateToken: string }
  | { kind: 'denied' };

interface JwtClaims {
  username: string | undefined;
  userId: number | undefined;
  exp: number | undefined;
  host: string | undefined;
}

/** SASL PLAIN payload: `authzid \0 authcid \0 password`. */
export function parsePlain(payload: string): { authzid: string; authcid: string; password: string } | undefined {
  const parts = payload.split('\0');
  if (parts.length !== 3) return undefined;
  const [authzid, authcid, password] = parts as [string, string, string];
  if (authcid === '' || password === '') return undefined;
  return { authzid, authcid, password };
}

/**
 * Splits a candidate trailing OTP off a password: a 6-digit TOTP, or cservice's
 * `abcde-12345` backup-code format. The split is only a *candidate* — the
 * caller tries the whole password first and falls back to the base only after
 * the whole password is rejected.
 */
export function splitOtp(password: string): { base: string; otp: string | undefined } {
  const backup = /^(.*)([a-z0-9]{5}-[a-z0-9]{5})$/.exec(password);
  if (backup) return { base: backup[1]!, otp: backup[2]! };

  const totp = /^(.+)(\d{6})$/.exec(password);
  if (totp) return { base: totp[1]!, otp: totp[2]! };

  return { base: password, otp: undefined };
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeBase64Url(input: string): string {
  return new TextDecoder().decode(base64UrlToBytes(input));
}
