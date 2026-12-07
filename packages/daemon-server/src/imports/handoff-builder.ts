/**
 * Purpose: Builds Cindy-style deterministic session handoff prompts with zero LLM summarization loss.
 * Context: Used when continuing an imported session whose external client holds a lock or across storage domains.
 * Exports/Usage: Export buildDeterministicHandoffPrompt from './handoff-builder.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./types.ts.
 */
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { BuildDeterministicHandoffInput, HandoffHistoryTurn } from './types.ts';

const DEFAULT_HANDOFF_MAX_CHARS = 40_000;
const MAX_LEDGER_FILES = 20;
const MAX_LEDGER_ACTIONS = 10;
const EARLY_USER_MAX_CHARS = 600;
const RECENT_TAIL_TURNS = 6;

const FILE_ARG_KEYS = ['Path', 'path', 'file_path', 'TargetFile', 'AbsolutePath', 'DirectoryPath'] as const;

function collectToolFilePaths(call: NormalizedToolCall, fileSet: Set<string>): void {
  for (const key of FILE_ARG_KEYS) {
    const val = call.arguments[key];
    if (typeof val === 'string' && val.trim()) {
      fileSet.add(val.trim());
    }
  }
}

function formatToolAction(call: NormalizedToolCall): string | undefined {
  if (call.toolName === 'run_command' || call.toolName === 'Bash') {
    const cmd = call.arguments.CommandLine ?? call.arguments.command;
    if (typeof cmd === 'string' && cmd.trim()) {
      return `cmd: ${cmd.trim().replace(/\s+/g, ' ').slice(0, 140)}`;
    }
  }
  if (call.toolName === 'invoke_subagent' || call.toolName === 'define_subagent' || call.toolName === 'swarm') {
    const role = call.arguments.role ?? call.arguments.typeName ?? call.arguments.name ?? call.arguments.objective;
    const desc = typeof role === 'string' && role.trim() ? role.trim().slice(0, 120) : call.canonicalName;
    return `agent(${call.toolName}): ${desc}`;
  }
  return undefined;
}

function extractWorkLedger(history: readonly HandoffHistoryTurn[]): {
  files: string[];
  actions: string[];
} {
  const fileSet = new Set<string>();
  const actions: string[] = [];
  for (const turn of history) {
    const calls = turn.meta?.trajectory?.toolCalls ?? [];
    for (const call of calls) {
      collectToolFilePaths(call, fileSet);
      const action = formatToolAction(call);
      if (action) actions.push(action);
    }
  }
  return {
    files: [...fileSet].slice(-MAX_LEDGER_FILES),
    actions: actions.slice(-MAX_LEDGER_ACTIONS),
  };
}

function summarizeTurnTools(turn: HandoffHistoryTurn): string {
  const calls = turn.meta?.trajectory?.toolCalls ?? [];
  if (calls.length === 0) return '';
  const summary = calls
    .slice(0, 8)
    .map((c) => `${c.canonicalName}[${c.status}]`)
    .join(', ');
  const extra = calls.length > 8 ? ` (+${calls.length - 8} more)` : '';
  return `\n  [Tools: ${summary}${extra}]`;
}

function formatTurnBlock(turn: HandoffHistoryTurn): string {
  const speaker = turn.senderKind === 'user' ? 'User' : `Assistant (${turn.senderId})`;
  const body = turn.content.trim();
  const toolLine = summarizeTurnTools(turn);
  return `[${speaker}]\n${body}${toolLine}`;
}

function buildEarlyUserDigest(history: readonly HandoffHistoryTurn[], coveredIndices: Set<number>): string {
  const items: string[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const turn = history[i];
    if (turn.senderKind !== 'user' || coveredIndices.has(i)) continue;
    const text = turn.content.trim().replace(/\s+/g, ' ');
    const clipped = text.length > EARLY_USER_MAX_CHARS ? `${text.slice(0, EARLY_USER_MAX_CHARS)}…` : text;
    items.push(`- (turn #${i + 1}) ${clipped}`);
  }
  if (items.length === 0) return '';
  return `Early user requests (preserved verbatim/clipped):\n${items.join('\n')}\n\n`;
}

function buildReplaySection(history: readonly HandoffHistoryTurn[], budgetChars: number): string {
  if (history.length === 0) return '(no prior messages)';
  const selected = new Set<number>();
  const blocks = history.map(formatTurnBlock);
  let usedChars = 0;

  const tryAdd = (idx: number, force = false): boolean => {
    if (selected.has(idx)) return true;
    const len = blocks[idx].length + 2;
    if (!force && usedChars + len > budgetChars) return false;
    selected.add(idx);
    usedChars += len;
    return true;
  };

  tryAdd(0, true);
  const tailStart = Math.max(0, history.length - RECENT_TAIL_TURNS);
  for (let i = history.length - 1; i >= tailStart; i -= 1) {
    tryAdd(i, true);
  }
  for (let i = tailStart - 1; i >= 1; i -= 1) {
    if (!tryAdd(i, false)) break;
  }

  const ordered = [...selected].sort((a, b) => a - b);
  const replayParts: string[] = [];
  let prevIdx = -1;
  for (const idx of ordered) {
    if (prevIdx !== -1 && idx > prevIdx + 1) {
      replayParts.push(`…(${idx - prevIdx - 1} records omitted here)…`);
    }
    replayParts.push(blocks[idx]);
    prevIdx = idx;
  }
  const earlyDigest = buildEarlyUserDigest(history, selected);
  return `${earlyDigest}${replayParts.join('\n\n')}`;
}

export function buildDeterministicHandoffPrompt(input: BuildDeterministicHandoffInput): string {
  const maxChars = Math.max(4_000, input.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS);
  const sourceLabel = input.sourceEngineLabel ?? 'previous session';
  const targetLabel = input.targetEngineLabel ?? 'the current runtime';
  const header = [
    '[Session handoff · internal context]',
    `This conversation was previously driven by ${sourceLabel}; from here on ${targetLabel} continues it in workspace "${input.cwd}".`,
    'Continue naturally in the first person without mentioning this handoff note or saying "according to the handoff summary".',
  ].join('\n');

  const ledger = extractWorkLedger(input.history);
  const ledgerLines: string[] = ['== Work ledger (auto-extracted) =='];
  ledgerLines.push(`Referenced files (${ledger.files.length}): ${ledger.files.length > 0 ? ledger.files.join(', ') : '(none)'}`);
  ledgerLines.push(
    `Recent commands & subagent dispatches (${ledger.actions.length}): ${ledger.actions.length > 0 ? ledger.actions.join(' | ') : '(none)'}`,
  );
  const ledgerSection = ledgerLines.join('\n');

  const footer = `== End of handoff note; the user's new message follows ==\n\n${input.newUserMessage}`;
  const reserved = header.length + ledgerSection.length + footer.length + 64;
  const replayBudget = Math.max(1_500, maxChars - reserved);
  const replaySection = `== Conversation replay ==\n${buildReplaySection(input.history, replayBudget)}`;

  return `${header}\n\n${ledgerSection}\n\n${replaySection}\n\n${footer}`;
}
