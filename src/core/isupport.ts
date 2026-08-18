import { CHANMODES_TOKEN, PREFIX_CHARS, PREFIX_MODES, USER_MODES } from './modes.ts';
import { CHANNEL_PREFIXES } from './casemap.ts';
import { clientTagDenyToken } from './message.ts';
import type { Limits } from '../config/schema.ts';

/** RPL_ISUPPORT carries at most 13 tokens per line, per convention. */
const TOKENS_PER_LINE = 13;

export interface IsupportInput {
  network: string;
  limits: Limits;
  /** CLIENTTAGDENY entries; the token is omitted entirely when empty. */
  clientTagDeny?: readonly string[];
}

export function buildIsupportTokens(input: IsupportInput): string[] {
  const { network, limits } = input;

  const tokens = input.clientTagDeny?.length
    ? [`CLIENTTAGDENY=${clientTagDenyToken(input.clientTagDeny)}`]
    : [];

  return [
    ...tokens,
    `NETWORK=${network}`,
    'CASEMAPPING=rfc1459',
    `CHANTYPES=${CHANNEL_PREFIXES}`,
    `CHANMODES=${CHANMODES_TOKEN}`,
    `PREFIX=(${PREFIX_MODES})${PREFIX_CHARS}`,
    `USERMODES=${USER_MODES}`,
    `MODES=${limits.modesPerLine}`,
    `NICKLEN=${limits.nicklen}`,
    `MAXNICKLEN=${limits.nicklen}`,
    `CHANNELLEN=${limits.channellen}`,
    `TOPICLEN=${limits.topiclen}`,
    `KICKLEN=${limits.kicklen}`,
    `AWAYLEN=${limits.awaylen}`,
    `CHANLIMIT=${CHANNEL_PREFIXES}:${limits.maxchannels}`,
    `MAXCHANNELS=${limits.maxchannels}`,
    `MAXLIST=b:${limits.maxbans}`,
    `MAXTARGETS=${limits.maxtargets}`,
    'STATUSMSG=@+',
    'EXTBAN=~,a',
    'SAFELIST',
    'WHOX',
  ];
}

/** Chunks tokens into 005 lines, each ending with the conventional trailing text. */
export function chunkIsupport(tokens: readonly string[]): string[][] {
  const lines: string[][] = [];
  for (let i = 0; i < tokens.length; i += TOKENS_PER_LINE) {
    lines.push(tokens.slice(i, i + TOKENS_PER_LINE));
  }
  return lines;
}
