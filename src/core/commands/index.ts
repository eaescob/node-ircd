import { Numeric } from '../numerics.ts';
import type { Message } from '../message.ts';
import type { IrcServer } from '../server.ts';
import type { User } from '../state/user.ts';

export interface CommandContext {
  server: IrcServer;
  user: User;
  msg: Message;
  params: string[];
}

export type CommandHandler = (ctx: CommandContext) => void | Promise<void>;

export interface CommandDef {
  name: string;
  minParams: number;
  handler: CommandHandler;
  /** Usable before registration completes. */
  allowUnregistered?: boolean;
  /** Rejected with ERR_ALREADYREGISTERED once registration completes. */
  unregisteredOnly?: boolean;
}

const registry = new Map<string, CommandDef>();

export function register(...defs: CommandDef[]): void {
  for (const def of defs) registry.set(def.name, def);
}

export function lookup(name: string): CommandDef | undefined {
  return registry.get(name);
}

/**
 * Runs one command.
 *
 * Deliberately *not* an `async function`: the overwhelming majority of commands
 * are synchronous, and returning a promise for those would force every line
 * through the microtask queue and needlessly serialize them. Only a handler
 * that actually awaits (today, just AUTHENTICATE) yields a promise, which is
 * what `IrcServer.handleLine` uses to decide whether ordering needs enforcing.
 */
export function dispatch(server: IrcServer, user: User, msg: Message): void | Promise<void> {
  const def = registry.get(msg.command);

  if (!def) {
    // Unknown commands are silently ignored before registration; a client
    // mid-handshake should not be spammed with 421 for probes.
    if (user.isRegistered) {
      server.sendNumeric(user, Numeric.ERR_UNKNOWNCOMMAND, [msg.command, 'Unknown command']);
    }
    return;
  }

  if (!user.isRegistered && !def.allowUnregistered) {
    server.sendNumeric(user, Numeric.ERR_NOTREGISTERED, ['You have not registered']);
    return;
  }

  if (user.isRegistered && def.unregisteredOnly) {
    server.sendNumeric(user, Numeric.ERR_ALREADYREGISTERED, ['You may not reregister']);
    return;
  }

  if (msg.params.length < def.minParams) {
    server.sendNumeric(user, Numeric.ERR_NEEDMOREPARAMS, [msg.command, 'Not enough parameters']);
    return;
  }

  try {
    const result = def.handler({ server, user, msg, params: msg.params });
    if (result instanceof Promise) {
      return result.catch((cause: unknown) => failCommand(server, user, msg, cause));
    }
  } catch (cause) {
    failCommand(server, user, msg, cause);
  }
}

/**
 * A handler that throws must not take the whole server down. The connection
 * that triggered it is dropped so the client is not left waiting on a reply
 * that will never come.
 */
function failCommand(server: IrcServer, user: User, msg: Message, cause: unknown): void {
  console.error(`[ircd] command ${msg.command} failed:`, cause);
  server.quit(user, 'Internal server error', 'Internal server error');
}

/** Splits a comma-separated target list, dropping empties and capping the count. */
export function splitTargets(value: string, max: number): string[] {
  const targets: string[] = [];
  for (const part of value.split(',')) {
    if (part === '') continue;
    targets.push(part);
    if (targets.length >= max) break;
  }
  return targets;
}
