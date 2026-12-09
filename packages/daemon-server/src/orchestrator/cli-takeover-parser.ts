/**
 * Purpose: Deterministic argument parser for dedicated MBot gateway CLI launchers (`mbot-agy` / `mbot-claude`).
 * Context: Used by Daemon tests/verification and mirrored verbatim by the materialized gateway launcher scripts.
 * Exports/Usage: Export ParsedCliTakeoverArgs and parsePresetCliTakeoverArgs from './cli-takeover-parser.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import {
  EFFORT_LEVELS,
  type EffortLevel,
  type SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';

export interface ParsedCliTakeoverArgs {
  readonly harness: 'agy' | 'claude-code';
  readonly routeId?: string;
  readonly providerId?: string;
  readonly accountId?: string;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly agentName?: string;
  readonly systemPromptFile?: string;
  readonly systemPrompt?: string;
  readonly sessionName?: string;
  readonly role?: string;
  readonly affairKey?: string;
  readonly permissionMode?: SessionPermissionMode;
  readonly outputFormat?: 'text' | 'json' | 'stream-json';
  readonly promptArg?: string;
}

const HELP_VERSION_TOKENS = new Set(['--help', '-h', '--version', '-v']);

const KNOWN_SKIP_VALUE_FLAGS = new Set([
  '--append-system-prompt',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--tools',
  '--max-turns',
  '--add-dir',
  '--fallback-model',
  '--session-id',
  '--resume',
  '-r',
  '--workspace',
  '--cwd',
  '--mcp-config',
  '--settings',
  '--setting-sources',
  '--plugin-dir',
  '--betas',
  '--json-schema',
  '--max-budget-usd',
  '--input-format',
  '--gemini-dir',
]);

const EFFORT_SET = new Set<string>(EFFORT_LEVELS);
const OUTPUT_FORMAT_SET = new Set<'text' | 'json' | 'stream-json'>(['text', 'json', 'stream-json']);

const PERMISSION_MODE_MAP: Record<string, SessionPermissionMode> = {
  bypassPermissions: 'bypass',
  bypass: 'bypass',
  acceptEdits: 'accept-edits',
  'accept-edits': 'accept-edits',
  auto: 'auto',
  default: 'default',
  plan: 'default',
};

interface MutableParseState {
  routeId?: string;
  providerId?: string;
  accountId?: string;
  model?: string;
  effort?: EffortLevel;
  agentName?: string;
  systemPromptFile?: string;
  systemPrompt?: string;
  sessionName?: string;
  role?: string;
  affairKey?: string;
  permissionMode?: SessionPermissionMode;
  outputFormat?: 'text' | 'json' | 'stream-json';
  printPromptArg?: string;
  positionalArgs: string[];
}

function trimOrUndefined(raw: string): string | undefined {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const VALUE_FLAG_HANDLERS: Record<string, (state: MutableParseState, value: string) => void> = {
  '--route': (state, value) => { state.routeId = trimOrUndefined(value); },
  '--provider': (state, value) => { state.providerId = trimOrUndefined(value); },
  '--account': (state, value) => { state.accountId = trimOrUndefined(value); },
  '--model': (state, value) => { state.model = trimOrUndefined(value); },
  '-m': (state, value) => { state.model = trimOrUndefined(value); },
  '--effort': (state, value) => {
    const norm = value.trim().toLowerCase();
    if (EFFORT_SET.has(norm)) state.effort = norm as EffortLevel;
  },
  '--agent': (state, value) => { state.agentName = trimOrUndefined(value); },
  '--system-prompt-file': (state, value) => { state.systemPromptFile = value; },
  '--system-prompt': (state, value) => { state.systemPrompt = value; },
  '--name': (state, value) => { state.sessionName = trimOrUndefined(value); },
  '-n': (state, value) => { state.sessionName = trimOrUndefined(value); },
  '--role': (state, value) => { state.role = trimOrUndefined(value); },
  '--affair': (state, value) => { state.affairKey = trimOrUndefined(value); },
  '--affair-key': (state, value) => { state.affairKey = trimOrUndefined(value); },
  '--permission-mode': (state, value) => {
    state.permissionMode = PERMISSION_MODE_MAP[value.trim()] ?? state.permissionMode;
  },
  '--output-format': (state, value) => {
    const fmt = value.trim() as 'text' | 'json' | 'stream-json';
    if (OUTPUT_FORMAT_SET.has(fmt)) state.outputFormat = fmt;
  },
};

function splitFlagToken(token: string): { flag: string; inlineValue?: string } {
  const eqIdx = token.indexOf('=');
  if (eqIdx <= 0) return { flag: token };
  return { flag: token.slice(0, eqIdx), inlineValue: token.slice(eqIdx + 1) };
}

function readValueArg(
  argv: readonly string[],
  index: number,
  inlineValue?: string,
): { value?: string; nextIndex: number } {
  if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index };
  const next = argv[index + 1];
  if (next === undefined) return { nextIndex: index };
  return { value: next, nextIndex: index + 1 };
}

function handlePrintFlag(
  state: MutableParseState,
  argv: readonly string[],
  index: number,
  inlineValue?: string,
): number {
  if (inlineValue !== undefined) {
    if (inlineValue.length > 0 && state.printPromptArg === undefined) state.printPromptArg = inlineValue;
    return index;
  }
  const next = argv[index + 1];
  if (next !== undefined && !next.startsWith('-') && !HELP_VERSION_TOKENS.has(next)) {
    if (state.printPromptArg === undefined) state.printPromptArg = next;
    return index + 1;
  }
  return index;
}

function skipKnownFlagValue(
  argv: readonly string[],
  index: number,
  inlineValue?: string,
): number {
  if (inlineValue !== undefined) return index;
  const next = argv[index + 1];
  return next !== undefined && !next.startsWith('-') ? index + 1 : index;
}

function applyValueFlag(
  handler: (state: MutableParseState, value: string) => void,
  state: MutableParseState,
  argv: readonly string[],
  index: number,
  inlineValue?: string,
): number {
  const read = readValueArg(argv, index, inlineValue);
  if (read.value !== undefined) handler(state, read.value);
  return read.nextIndex;
}

function consumeArgToken(
  state: MutableParseState,
  argv: readonly string[],
  index: number,
): number {
  const token = argv[index];
  const { flag, inlineValue } = splitFlagToken(token);
  if (flag === '-p' || flag === '--print') return handlePrintFlag(state, argv, index, inlineValue);
  if (flag === '--dangerously-skip-permissions') {
    state.permissionMode = 'bypass';
    return index;
  }
  const handler = VALUE_FLAG_HANDLERS[flag];
  if (handler) return applyValueFlag(handler, state, argv, index, inlineValue);
  if (KNOWN_SKIP_VALUE_FLAGS.has(flag)) return skipKnownFlagValue(argv, index, inlineValue);
  if (!token.startsWith('-')) state.positionalArgs.push(token);
  return index;
}

const OPTIONAL_RESULT_FIELDS = [
  'routeId',
  'providerId',
  'accountId',
  'model',
  'effort',
  'agentName',
  'systemPromptFile',
  'systemPrompt',
  'sessionName',
  'role',
  'affairKey',
  'permissionMode',
  'outputFormat',
] as const;

type MutableParsedCliTakeoverArgs = {
  -readonly [K in keyof ParsedCliTakeoverArgs]: ParsedCliTakeoverArgs[K];
};

function buildParsedResult(
  harness: 'agy' | 'claude-code',
  state: MutableParseState,
): ParsedCliTakeoverArgs {
  const positionalPrompt = state.positionalArgs.length > 0 ? state.positionalArgs.join(' ') : undefined;
  const promptArg = state.printPromptArg ?? positionalPrompt;
  const out: MutableParsedCliTakeoverArgs = { harness };
  for (const key of OPTIONAL_RESULT_FIELDS) {
    if (state[key] !== undefined) (out as Record<string, unknown>)[key] = state[key];
  }
  if (promptArg !== undefined) out.promptArg = promptArg;
  return out;
}

export function parsePresetCliTakeoverArgs(
  harness: 'agy' | 'claude-code',
  argv: readonly string[],
): ParsedCliTakeoverArgs | null {
  const state: MutableParseState = { positionalArgs: [] };
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      state.positionalArgs.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (HELP_VERSION_TOKENS.has(token)) return null;
    i = consumeArgToken(state, argv, i);
  }
  return buildParsedResult(harness, state);
}
