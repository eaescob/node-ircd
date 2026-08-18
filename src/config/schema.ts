import { z } from 'zod';

/**
 * Server numerics are P10 numnicks: two characters from the base64 alphabet,
 * giving 0..4095. See core/numnick.ts.
 */
const serverNumeric = z
  .string()
  .regex(/^[A-Za-z0-9[\]]{2}$/, 'must be two characters from the P10 base64 alphabet (A-Z a-z 0-9 [ ])');

const hostname = z.string().min(1).max(63);
const port = z.number().int().min(1).max(65535);

const tlsFiles = z.object({
  cert: z.string().min(1),
  key: z.string().min(1),
  ca: z.string().optional(),
  /** Request a client certificate (needed later for SASL EXTERNAL). */
  requestCert: z.boolean().default(false),
});

const tcpListener = z.object({
  type: z.literal('tcp'),
  host: z.string().default('0.0.0.0'),
  port,
});

const tlsListener = z.object({
  type: z.literal('tls'),
  host: z.string().default('0.0.0.0'),
  port,
  tls: tlsFiles,
});

const wsListener = z.object({
  type: z.literal('ws'),
  host: z.string().default('0.0.0.0'),
  port,
  path: z.string().startsWith('/').default('/irc'),
  /** Serve wss:// directly. Omit when terminating TLS at Cloudflare/a reverse proxy. */
  tls: tlsFiles.optional(),
  /**
   * Trust X-Forwarded-For / CF-Connecting-IP from these CIDRs or IPs.
   * Required for correct client IPs when running behind Cloudflare.
   */
  trustedProxies: z.array(z.string()).default([]),
});

const listener = z.discriminatedUnion('type', [tcpListener, tlsListener, wsListener]);

const limits = z.object({
  nicklen: z.number().int().min(1).max(63).default(15),
  topiclen: z.number().int().min(1).default(390),
  kicklen: z.number().int().min(1).default(250),
  awaylen: z.number().int().min(1).default(160),
  channellen: z.number().int().min(1).default(200),
  maxchannels: z.number().int().min(1).default(20),
  maxbans: z.number().int().min(1).default(45),
  maxtargets: z.number().int().min(1).default(4),
  /** Modes accepted per MODE command; becomes the MODES= ISUPPORT token. */
  modesPerLine: z.number().int().min(1).default(6),
  /** Seconds of silence before the server PINGs a client. */
  pingFrequency: z.number().int().min(10).default(120),
  /** Seconds to wait for the PONG before closing the link. */
  pingTimeout: z.number().int().min(5).default(120),
  /** Seconds an unregistered connection may linger. */
  registrationTimeout: z.number().int().min(5).default(60),
  /**
   * Seconds of silence on a server link before it is PINGed. Shorter than the
   * client default: a dead link strands every user behind it, so it is worth
   * detecting sooner than one idle client.
   */
  linkPingFrequency: z.number().int().min(5).default(60),
  /**
   * Seconds to wait for a link's PONG before declaring a netsplit. Also bounds
   * how long a peer may sit in the handshake without completing it.
   */
  linkPingTimeout: z.number().int().min(5).default(60),
  /** Bytes of unparsed input tolerated per connection before the link is dropped. */
  recvQueueBytes: z.number().int().min(1024).default(65536),
});

const cservice = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().url(),
  /** cservice-api mounts its routes under {apiPrefix}/v1. */
  apiPrefix: z.string().startsWith('/').default('/api'),
  /** Defaults to {baseUrl}/.well-known/jwks.json when omitted. */
  jwksUrl: z.string().url().optional(),
  jwksCacheSeconds: z.number().int().min(60).default(3600),
  requestTimeoutMs: z.number().int().min(100).default(5000),
  /**
   * Host to assign a user on successful authentication, i.e. cservice-driven
   * chghost. `{account}` is substituted with the authenticated account name.
   *
   * This deliberately replaces ircu2's `+x` self-cloaking: the account system
   * decides the host, not the user. If cservice-api ever returns a `host` or
   * `vhost` claim in its JWT, that takes precedence over this template.
   *
   * Omit to leave hosts untouched on login.
   */
  cloakTemplate: z.string().includes('{account}').optional(),
});

const stsPolicy = z.object({
  enabled: z.boolean().default(false),
  /** Port clients should reconnect to over TLS. */
  port,
  /** Seconds a client should remember the policy. */
  duration: z.number().int().min(0).default(2592000),
  preload: z.boolean().default(false),
});

const caps = z.object({
  sts: stsPolicy.optional(),
  /** Capabilities to withhold from CAP LS, by token name. Useful for bisecting client bugs. */
  disabled: z.array(z.string()).default([]),
  /**
   * Client-only tags this server refuses to relay, without the `+` prefix.
   *
   * Advertised as the CLIENTTAGDENY ISUPPORT token, matching ircu2. A single
   * `*` denies everything, and `*` followed by `-name` entries denies all but
   * those — the inverted form the token defines.
   */
  clientTagDeny: z.array(z.string()).default([]),
});

export const configSchema = z.object({
  server: z.object({
    name: hostname.regex(/\./, 'server name must be a dotted hostname, e.g. irc.example.org'),
    numeric: serverNumeric,
    description: z.string().default('node-ircd'),
    network: z.string().min(1).default('Undernet'),
    /** Shown in 002/003; defaults to the package version. */
    adminEmail: z.string().email().optional(),
    /**
     * Announce this server as a services (U-lined) server. Only a services
     * peer may send SETHOST, so leave this false on an ordinary server.
     */
    services: z.boolean().default(false),
  }),
  listeners: z.array(listener).min(1, 'at least one listener is required'),
  limits: limits.default({}),
  cservice: cservice.optional(),
  caps: caps.default({}),
  motd: z
    .object({
      /** Path to a text file; each line becomes a 372. */
      file: z.string().optional(),
      /** Inline alternative, used when `file` is absent. */
      lines: z.array(z.string()).default([]),
    })
    .default({}),
  /**
   * Where other servers connect *to us*. Omit on a leaf that only dials out.
   * Keep this on a separate port from client listeners — it speaks P10, not the
   * client protocol, and should not be publicly reachable.
   */
  linkListener: z
    .object({
      host: z.string().default('0.0.0.0'),
      port,
      path: z.string().startsWith('/').default('/link'),
      tls: tlsFiles.optional(),
    })
    .optional(),

  /** Peer servers. */
  links: z
    .array(
      z.object({
        name: hostname,
        numeric: serverNumeric,
        /** 'uplink' = we dial them; 'leaf' = they dial us. */
        role: z.enum(['uplink', 'leaf']),
        /** Required for role 'uplink'; ignored for 'leaf'. */
        url: z.string().url().optional(),
        secret: z.string().min(32, 'link secrets must be at least 32 characters'),
      }),
    )
    .default([])
    .refine(
      (links) => links.every((link) => link.role !== 'uplink' || link.url !== undefined),
      { message: "links with role 'uplink' need a url to dial" },
    ),
});

export type Config = z.infer<typeof configSchema>;
export type ListenerConfig = z.infer<typeof listener>;
export type Limits = z.infer<typeof limits>;
export type CserviceConfig = z.infer<typeof cservice>;
export type StsPolicy = z.infer<typeof stsPolicy>;
