/**
 * The entire I/O surface of the core.
 *
 * Anything a runtime must provide lives here: the core never imports node:net,
 * node:tls, ws, or any runtime-specific API. That is what lets the same
 * protocol implementation run under Node, a Cloudflare Durable Object, and a
 * Vercel function without forking.
 */

export type TransportKind = 'tcp' | 'tls' | 'ws';

export interface RemoteInfo {
  ip: string;
  port: number;
  /** True when the client reached us over TLS, either directly or via a trusted proxy. */
  secure: boolean;
}

export interface Transport {
  readonly id: string;
  readonly kind: TransportKind;
  readonly remote: RemoteInfo;
  /** Port on this server the client connected to; used for STS policy decisions. */
  readonly localPort: number;
  /** Sends one IRC message. The transport appends CRLF (or frames it, for WS). */
  send(line: string): void;
  /** Sends an ERROR and closes. Implementations must tolerate repeat calls. */
  close(reason?: string): void;
  readonly closed: boolean;
}

/**
 * Splits a byte stream into IRC lines. Both CR and LF terminate a line and
 * empty lines are dropped, matching how servers tolerate clients that send
 * bare LF.
 *
 * `maxLineBytes` guards against a client that never sends a terminator; when
 * exceeded, `overflow` is set and the caller drops the connection rather than
 * buffering without bound.
 */
export class LineBuffer {
  #buffer = '';
  #overflow = false;
  readonly #maxLineBytes: number;
  readonly #decoder = new TextDecoder('utf-8', { fatal: false });

  constructor(maxLineBytes: number) {
    this.#maxLineBytes = maxLineBytes;
  }

  get overflow(): boolean {
    return this.#overflow;
  }

  push(chunk: Uint8Array): string[] {
    // `stream: true` holds back a partial multi-byte sequence until its
    // remaining bytes arrive, so a character split across TCP segments is not
    // corrupted into U+FFFD.
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    return this.#drain();
  }

  pushText(text: string): string[] {
    this.#buffer += text;
    return this.#drain();
  }

  #drain(): string[] {
    const lines: string[] = [];

    for (;;) {
      const index = this.#buffer.search(/[\r\n]/);
      if (index === -1) break;
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (line !== '') lines.push(line);
    }

    if (this.#buffer.length > this.#maxLineBytes) this.#overflow = true;
    return lines;
  }
}
