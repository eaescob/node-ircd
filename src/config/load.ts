import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { configSchema, type Config } from './schema.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Validation errors are the primary UX of this file, so every issue is reported
 * with its full JSON path rather than a bare message.
 */
export function parseConfig(raw: unknown, source = '<inline>'): Config {
  const result = configSchema.safeParse(raw);
  if (result.success) return result.data;

  const issues = result.error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `  ${path}: ${issue.message}`;
    })
    .join('\n');

  throw new ConfigError(`invalid configuration in ${source}:\n${issues}`);
}

export async function loadConfig(path: string): Promise<Config> {
  const absolute = resolve(path);

  let text: string;
  try {
    text = await readFile(absolute, 'utf8');
  } catch (cause) {
    throw new ConfigError(`cannot read config file ${absolute}: ${(cause as Error).message}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(stripJsonComments(text));
  } catch (cause) {
    throw new ConfigError(`config file ${absolute} is not valid JSON: ${(cause as Error).message}`);
  }

  const config = parseConfig(json, absolute);
  return resolvePaths(config, dirname(absolute));
}

/** Relative paths in the config are resolved against the config file, not the cwd. */
function resolvePaths(config: Config, baseDir: string): Config {
  for (const listener of config.listeners) {
    if ('tls' in listener && listener.tls) {
      listener.tls.cert = resolve(baseDir, listener.tls.cert);
      listener.tls.key = resolve(baseDir, listener.tls.key);
      if (listener.tls.ca) listener.tls.ca = resolve(baseDir, listener.tls.ca);
    }
  }
  if (config.motd.file) config.motd.file = resolve(baseDir, config.motd.file);
  return config;
}

/**
 * Allows `//` and `/* *\/` comments in the config file. JSON proper has none, but a
 * config a human maintains needs them, and the alternative is a second file format.
 * String literals are tracked so URLs like https:// survive.
 */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\') {
        // Copy the escaped character verbatim so \" does not end the string.
        if (next !== undefined) {
          out += next;
          i++;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      inLine = true;
      i++;
    } else if (ch === '/' && next === '*') {
      inBlock = true;
      i++;
    } else {
      out += ch;
    }
  }

  return out;
}
