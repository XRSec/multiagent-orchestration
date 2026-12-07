/**
 * Purpose: Shared pure utilities for live Claude Code and AGY subagent trackers.
 * Context: Provides immutable SubagentTrajectory cloning, CLI claude command detection, JSON output parsing, and duration math.
 * Exports/Usage: Export cloneRootCall, detectCliSubagentCommand, parseCliJsonOutput, extractTextContent, computeSubagentDurationMs, truncateSubagentText.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import path from 'node:path';
import type {
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '../contracts.ts';

export const CLAUDE_CLI_SUBAGENT_RE =
  /\bclaude\b[\s\S]*?(?:--agent\s+['"]?([\w-]+)['"]?|--system-prompt-file\s+('[^']+'|"[^"]+"|\S+)|--resume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?)/i;
export const MAX_SUBAGENT_OUTPUT_CHARS = 12_000;
export const MAX_SUBAGENT_DEPTH = 8;

const CLAUDE_AGENT_RE = /--agent\s+['"]?([\w-]+)['"]?/;
const CLAUDE_PROMPT_FILE_RE = /--system-prompt-file\s+('[^']+'|"[^"]+"|\S+)/;
const CLAUDE_RESUME_RE =
  /--resume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i;
const CLAUDE_REDIRECT_JSON_RE = /(?:^|[^2])>\s*['"]?([^\s'"]+\.json)['"]?/;
const MAX_BRIEF_TITLE_CHARS = 96;

export interface DetectedCliSubagentCommand {
  subagentType: string;
  description: string;
  prompt: string;
  model?: string;
  resumeSessionId?: string;
  redirectOutputPath?: string;
}

export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function truncateSubagentText(text: string): string {
  return text.length <= MAX_SUBAGENT_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_SUBAGENT_OUTPUT_CHARS)}\n...[truncated]`;
}

export function extractTextContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        const rec = asPlainRecord(item);
        const nested = asPlainRecord(rec?.content);
        if (typeof rec?.text === 'string') return rec.text;
        if (typeof nested?.text === 'string') return nested.text;
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join('\n');
  }
  const rec = asPlainRecord(raw);
  if (rec) {
    const direct = readNonEmptyString(rec.stdout) ?? readNonEmptyString(rec.output) ?? readNonEmptyString(rec.result);
    if (direct) return direct;
  }
  return raw === undefined || raw === null ? '' : JSON.stringify(raw);
}

function truncateBriefTitle(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length <= MAX_BRIEF_TITLE_CHARS
    ? compact
    : `${compact.slice(0, MAX_BRIEF_TITLE_CHARS - 3).trimEnd()}...`;
}

function cleanBriefFieldValue(raw: string, closingTag: string): string {
  return raw
    .replace(new RegExp(`\\s*<\\/${closingTag}>[\\s\\S]*$`, 'i'), '')
    .replace(/\s+(?:1>|2>|>)[^\r\n]*$/, '')
    .replace(/\s+-\s+[A-Z][A-Z0-9_ &]+:[\s\S]*$/, '')
    .trim();
}

function extractBriefTitle(cmd: string): string | undefined {
  const objectiveMatch = /JOB_ID\s*&\s*OBJECTIVE:\s*([^\r\n]+)/i.exec(cmd);
  if (objectiveMatch?.[1]) {
    const cleaned = cleanBriefFieldValue(objectiveMatch[1], 'task_brief');
    if (cleaned) return truncateBriefTitle(cleaned);
  }
  if (/<repair_brief>/i.test(cmd)) {
    const roundMatch = /ROUND:\s*(\d+)(?:\s+of\s+\d+)?/i.exec(cmd);
    if (roundMatch?.[1]) {
      const base = `Warm Repair R${roundMatch[1]}`;
      const snippetMatch = /(?:SURGICAL_DELTA|FAILED_CRITERIA):\s*([^\r\n]+)/i.exec(cmd);
      const snippet = snippetMatch?.[1] ? cleanBriefFieldValue(snippetMatch[1], 'repair_brief') : '';
      if (snippet && !/^(?:\.\.\.|TBD|N\/A|<[^>]+>)$/i.test(snippet)) {
        return truncateBriefTitle(`${base}: ${snippet}`);
      }
      return base;
    }
  }
  return undefined;
}

export function detectCliSubagentCommand(
  args: Record<string, unknown>,
  commandKeys: readonly string[],
): DetectedCliSubagentCommand | undefined {
  let cmd: string | undefined;
  for (const key of commandKeys) {
    cmd = readNonEmptyString(args[key]);
    if (cmd) break;
  }
  if (!cmd) return undefined;
  const claudeIdx = cmd.search(/\bclaude\b/);
  if (claudeIdx < 0) return undefined;
  const claudeCmd = cmd.slice(claudeIdx);
  const agentName = CLAUDE_AGENT_RE.exec(claudeCmd)?.[1];
  const promptFileRaw = CLAUDE_PROMPT_FILE_RE.exec(claudeCmd)?.[1];
  const resumeSessionId = CLAUDE_RESUME_RE.exec(claudeCmd)?.[1];
  if (!agentName && !promptFileRaw && !resumeSessionId) return undefined;
  const fileLabel = promptFileRaw
    ? path.basename(promptFileRaw.replace(/^['"]|['"]$/g, '')).replace(/\.(md|txt)$/i, '')
    : undefined;
  const subagentType = agentName || fileLabel || (resumeSessionId ? 'claude-resume' : 'claude-cli');
  const modelMatch = /--model\s+([^\s'"]+)/.exec(claudeCmd);
  const redirectOutputPath = CLAUDE_REDIRECT_JSON_RE.exec(claudeCmd)?.[1];
  const description =
    extractBriefTitle(cmd) ??
    readNonEmptyString(args.description) ??
    readNonEmptyString(args.Description) ??
    readNonEmptyString(args.toolSummary) ??
    subagentType;
  return {
    subagentType,
    description,
    prompt: cmd,
    ...(modelMatch?.[1] ? { model: modelMatch[1] } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(redirectOutputPath ? { redirectOutputPath } : {}),
  };
}

export function parseCliJsonOutput(rawOutput: unknown): {
  agentId?: string;
  finalOutput?: string;
  isError: boolean;
} | undefined {
  const rec = asPlainRecord(rawOutput);
  if (rec) {
    const agentId = readNonEmptyString(rec.session_id) ?? readNonEmptyString(rec.sessionId) ?? readNonEmptyString(rec.conversationId) ?? readNonEmptyString(rec.agentId);
    const finalOutput = typeof rec.result === 'string' ? rec.result : undefined;
    if (agentId || finalOutput !== undefined) return { agentId, finalOutput, isError: rec.is_error === true };
  }
  const trimmed = extractTextContent(rawOutput).trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = asPlainRecord(JSON.parse(trimmed));
    if (!parsed) return undefined;
    const agentId = readNonEmptyString(parsed.session_id) ?? readNonEmptyString(parsed.sessionId) ?? readNonEmptyString(parsed.conversationId) ?? readNonEmptyString(parsed.agentId);
    const finalOutput = typeof parsed.result === 'string' ? parsed.result : undefined;
    return agentId || finalOutput !== undefined ? { agentId, finalOutput, isError: parsed.is_error === true } : undefined;
  } catch {
    return undefined;
  }
}

export function computeSubagentDurationMs(startedAt: string | undefined, completedAt: string): number | undefined {
  if (!startedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

function cloneChildCall(call: SubagentChildToolCall): SubagentChildToolCall {
  return {
    ...call,
    arguments: { ...call.arguments },
    ...(call.subagent ? { subagent: cloneSubagent(call.subagent) } : {}),
  };
}

function cloneSubagent(sub: SubagentTrajectory): SubagentTrajectory {
  return {
    ...sub,
    ...(sub.toolCalls ? { toolCalls: sub.toolCalls.map(cloneChildCall) } : {}),
  };
}

export function cloneRootCall(call: NormalizedToolCall): NormalizedToolCall {
  return {
    ...call,
    arguments: { ...call.arguments },
    ...(call.subagent ? { subagent: cloneSubagent(call.subagent) } : {}),
  };
}
