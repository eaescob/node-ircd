export interface SaslIdentity {
  account: string;
  accountId?: number | undefined;
  /** Unix seconds at which the underlying token expires, if known. */
  expiresAt?: number | undefined;
  /**
   * Host to cloak this user to, decided by the account system rather than by
   * the user. Present when the provider was given a cloak template or the
   * backend returned one; absent means leave the host alone.
   */
  host?: string | undefined;
}

export type SaslResult =
  | { ok: true; identity: SaslIdentity }
  | { ok: false; reason: string };

export interface SaslContext {
  /** True when the client is on a TLS connection; some mechanisms require it. */
  secure: boolean;
  ip: string;
}

/**
 * Pluggable authentication backend. Keeping this an interface means the core
 * has no dependency on cservice-api specifically, and tests can substitute a
 * stub without a network.
 */
export interface SaslProvider {
  readonly mechanisms: readonly string[];
  /** `payload` is the already base64-decoded client response. */
  authenticate(mechanism: string, payload: string, ctx: SaslContext): Promise<SaslResult>;
}
