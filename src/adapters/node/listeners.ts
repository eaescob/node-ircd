import { createServer as createTcpServer, type Server as NetServer } from 'node:net';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:tls';
import { readFile } from 'node:fs/promises';
import { attachSocket } from './socket.ts';
import type { IrcServer } from '../../core/server.ts';
import type { ListenerConfig } from '../../config/schema.ts';

export interface Listener {
  readonly description: string;
  close(): Promise<void>;
}

export async function startTcpListener(
  server: IrcServer,
  config: Extract<ListenerConfig, { type: 'tcp' }>,
): Promise<Listener> {
  const net: NetServer = createTcpServer((socket) => attachSocket(server, socket, 'tcp', config.port));
  await listen(net, config.port, config.host);

  return {
    description: `tcp ${config.host}:${config.port}`,
    close: () => closeServer(net),
  };
}

export async function startTlsListener(
  server: IrcServer,
  config: Extract<ListenerConfig, { type: 'tls' }>,
): Promise<Listener> {
  const [cert, key, ca] = await Promise.all([
    readFile(config.tls.cert),
    readFile(config.tls.key),
    config.tls.ca ? readFile(config.tls.ca) : Promise.resolve(undefined),
  ]);

  const tls: TlsServer = createTlsServer(
    {
      cert,
      key,
      ca,
      requestCert: config.tls.requestCert,
      // A client cert we cannot verify is still useful (it identifies the user
      // by fingerprint), so an unknown CA must not abort the handshake.
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    },
    (socket) => attachSocket(server, socket, 'tls', config.port),
  );

  tls.on('tlsClientError', () => {
    // Probes and scanners produce these constantly; logging each is noise.
  });

  await listen(tls, config.port, config.host);

  return {
    description: `tls ${config.host}:${config.port}`,
    close: () => closeServer(tls),
  };
}

function listen(server: NetServer | TlsServer, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

function closeServer(server: NetServer | TlsServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
