import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { IrcServer } from '../../core/server.ts';
import { CserviceSaslProvider } from '../../core/sasl/cservice.ts';
import { ConfigError, loadConfig } from '../../config/load.ts';
import { startTcpListener, startTlsListener, type Listener } from './listeners.ts';
import { startWebSocketListener } from './websocket.ts';
import { startLinkListener, startUplinks } from './linkws.ts';
import type { Config } from '../../config/schema.ts';

const TICK_INTERVAL_MS = 5000;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c', default: 'config/ircd.json' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log('Usage: node src/adapters/node/main.ts --config <path/to/ircd.json>');
    return;
  }

  const config = await loadConfig(values.config!);
  const server = new IrcServer({
    config,
    motd: await loadMotd(config),
    sasl: config.cservice?.enabled ? new CserviceSaslProvider(config.cservice) : undefined,
  });

  const listeners = await startListeners(server, config);

  if (config.linkListener) {
    listeners.push(await startLinkListener(server, config.linkListener));
  }
  const uplinks = startUplinks(server, config);

  for (const listener of listeners) console.log(`[ircd] listening on ${listener.description}`);
  for (const link of config.links) {
    console.log(`[ircd] link ${link.name} (${link.numeric}) as ${link.role}${link.url ? ` -> ${link.url}` : ''}`);
  }
  console.log(`[ircd] ${config.server.name} (${config.server.numeric}) ready on network ${config.server.network}`);
  if (!config.cservice?.enabled) {
    console.log('[ircd] cservice-api is disabled; SASL will not be advertised');
  }

  const timer = setInterval(() => server.tick(), TICK_INTERVAL_MS);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[ircd] ${signal} received, shutting down`);
    clearInterval(timer);
    for (const uplink of uplinks) uplink.stop();
    await Promise.all(listeners.map((listener) => listener.close()));
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function startListeners(server: IrcServer, config: Config): Promise<Listener[]> {
  const started: Listener[] = [];

  try {
    for (const listener of config.listeners) {
      switch (listener.type) {
        case 'tcp':
          started.push(await startTcpListener(server, listener));
          break;
        case 'tls':
          started.push(await startTlsListener(server, listener));
          break;
        case 'ws':
          started.push(await startWebSocketListener(server, listener));
          break;
      }
    }
  } catch (cause) {
    // Half-open listeners would keep the process alive after a failed start.
    await Promise.all(started.map((listener) => listener.close()));
    throw cause;
  }

  return started;
}

/** The core does no I/O, so the MOTD file is read here and handed in. */
async function loadMotd(config: Config): Promise<string[]> {
  if (!config.motd.file) return config.motd.lines;
  try {
    const text = await readFile(config.motd.file, 'utf8');
    return text.split(/\r?\n/).filter((line, index, all) => line !== '' || index < all.length - 1);
  } catch (cause) {
    console.warn(`[ircd] could not read MOTD file ${config.motd.file}: ${(cause as Error).message}`);
    return config.motd.lines;
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`[ircd] ${error.message}`);
  } else {
    console.error('[ircd] failed to start:', error);
  }
  process.exit(1);
});
