/**
 * Purpose: Shared pure utilities for live Claude Code and AGY subagent trackers.
 * Context: Provides immutable SubagentTrajectory cloning, CLI claude command detection, JSON output parsing, and duration math.
 * Exports/Usage: Export cloneRootCall, detectCliSubagentCommand, detectAgySubagentSeed, withRedirectOutputPath, AGY_SUBAGENT_TOOLS, parseCliJsonOutput, extractSubagentSessionHint, hasFinalSubagentOutput, isAsyncDispatchAckOutput, isSendMessageTool, extractSendMessageFields, extractTextContent, computeSubagentDurationMs, truncateSubagentText.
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
export const AGY_SUBAGENT_TOOLS = new Set(['invoke_subagent', 'spawn_agent', 'agent', 'task']);
const AGY_COMMAND_TOOLS = new Set(['run_command', 'execute_command', 'bash']);

export interface AgySubagentSeedResult {
  readonly subagent: SubagentTrajectory;
  readonly redirectOutputPath?: string;
}

const CLAUDE_AGENT_RE = /--agent\s+['"]?([\w-]+)['"]?/;
const CLAUDE_PROMPT_FILE_RE = /--system-prompt-file\s+('[^']+'|"[^"]+"|\S+)/;
const CLAUDE_RESUME_RE =
  /--resume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i;
const CLAUDE_REDIRECT_JSON_RE = /(?:^|[^2])>\s*['"]?([^\s'"]+\.json)['"]?/;
const MAX_BRIEF_TITLE_CHARS = 96;
const ASYNC_ACK_STATUSES = new Set([
  'dispatched',
  'started',
  'running',
  'pending',
  'queued',
  'accepted',
  'created',
]);
const ASYNC_ACK_PHRASES_RE =
  /\b(?:created the following subagent|the subagent will send you a message when it has completed|will send (?:you|the parent) a message when (?:it has |it )?complete[sd]?|(?:async(?:hronous)?\s+)?subagent\s+(?:has been\s+)?(?:dispatched|started|created|launched|spawned|queued|accepted)|subagent\s+(?:is\s+)?(?:now\s+)?running\s+in\s+(?:the\s+)?background)\b/i;
const ASYNC_ACK_SHORT_STATUS_RE =
  /^(?:status\s*:\s*)?(?:subagent\s+)?(?:dispatched|started|created|spawned|launched|queued|pending|running|accepted)[.!\s]*$/i;
const PLAIN_SESSION_HINT_RE =
  /\b(?:conversationId|agentId|sessionId|conversation_id|agent_id|session_id)\s*[:=]\s*["']?([A-Za-z0-9._:-]{2,})["']?/i;
const SEND_MESSAGE_RECIPIENT_KEYS = [
  'Recipient',
  'recipient',
  'recipientId',
  'recipient_id',
  'targetSessionId',
  'target_session_id',
  'conversationId',
  'conversation_id',
  'agentId',
  'agent_id',
  'sessionId',
  'session_id',
  'to',
] as const;
const SEND_MESSAGE_BODY_KEYS = ['Message', 'message', 'content', 'text', 'body'] as const;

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

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    return asPlainRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function buildCliDescription(args: Record<string, unknown>, cmd: string, fallback: string): string {
  return extractBriefTitle(cmd) ?? pickFirstStringField(args, ['description', 'Description', 'toolSummary']) ?? fallback;
}

function buildCliSubagentType(
  agentName: string | undefined,
  promptFileRaw: string | undefined,
  resumeSessionId: string | undefined,
): string {
  if (agentName) return agentName;
  if (promptFileRaw) {
    return path.basename(promptFileRaw.replace(/^['"]|['"]$/g, '')).replace(/\.(md|txt)$/i, '');
  }
  return resumeSessionId ? 'claude-resume' : 'claude-cli';
}

export function detectCliSubagentCommand(
  args: Record<string, unknown>,
  commandKeys: readonly string[],
): DetectedCliSubagentCommand | undefined {
  const cmd = pickFirstStringField(args, commandKeys);
  if (!cmd) return undefined;
  const claudeIdx = cmd.search(/\bclaude\b/);
  if (claudeIdx < 0) return undefined;
  const claudeCmd = cmd.slice(claudeIdx);
  const agentName = CLAUDE_AGENT_RE.exec(claudeCmd)?.[1];
  const promptFileRaw = CLAUDE_PROMPT_FILE_RE.exec(claudeCmd)?.[1];
  const resumeSessionId = CLAUDE_RESUME_RE.exec(claudeCmd)?.[1];
  if (!agentName && !promptFileRaw && !resumeSessionId) return undefined;
  const subagentType = buildCliSubagentType(agentName, promptFileRaw, resumeSessionId);
  const model = /--model\s+([^\s'"]+)/.exec(claudeCmd)?.[1];
  const redirectOutputPath = CLAUDE_REDIRECT_JSON_RE.exec(claudeCmd)?.[1];
  return {
    subagentType,
    description: buildCliDescription(args, cmd, subagentType),
    prompt: cmd,
    ...(model ? { model } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(redirectOutputPath ? { redirectOutputPath } : {}),
  };
}

function parseCliOutputRecord(rec: Record<string, unknown> | undefined): {
  agentId?: string;
  finalOutput?: string;
  isError: boolean;
} | undefined {
  if (!rec) return undefined;
  const agentId = pickSessionHintFromRecord(rec);
  const finalOutput = typeof rec.result === 'string' ? rec.result : undefined;
  return agentId || finalOutput !== undefined ? { agentId, finalOutput, isError: rec.is_error === true } : undefined;
}

export function parseCliJsonOutput(rawOutput: unknown): {
  agentId?: string;
  finalOutput?: string;
  isError: boolean;
} | undefined {
  const direct = parseCliOutputRecord(asPlainRecord(rawOutput));
  if (direct) return direct;
  return parseCliOutputRecord(tryParseJsonRecord(extractTextContent(rawOutput).trim()));
}

function pickSessionHintFromRecord(rec: Record<string, unknown> | undefined): string | undefined {
  if (!rec) return undefined;
  return (
    readNonEmptyString(rec.agentId) ??
    readNonEmptyString(rec.conversationId) ??
    readNonEmptyString(rec.sessionId) ??
    readNonEmptyString(rec.session_id)
  );
}

export function extractSubagentSessionHint(rawOutput: unknown): string | undefined {
  const direct = pickSessionHintFromRecord(asPlainRecord(rawOutput));
  if (direct) return direct;
  const cliHint = parseCliJsonOutput(rawOutput)?.agentId;
  if (cliHint) return cliHint;
  const text = typeof rawOutput === 'string' ? rawOutput.trim() : extractTextContent(rawOutput).trim();
  if (!text) return undefined;
  if (text.startsWith('{')) {
    try {
      const parsedHint = pickSessionHintFromRecord(asPlainRecord(JSON.parse(text)));
      if (parsedHint) return parsedHint;
    } catch {
      // Fall through to plain-text hint matching.
    }
  }
  const match = PLAIN_SESSION_HINT_RE.exec(text);
  return match?.[1] && !/^(?:null|undefined|none|n\/a|true|false)$/i.test(match[1]) ? match[1] : undefined;
}

function isAsyncDispatchAckText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return ASYNC_ACK_PHRASES_RE.test(trimmed) || ASYNC_ACK_SHORT_STATUS_RE.test(trimmed);
}

function isAsyncDispatchAckRecord(rec: Record<string, unknown>): boolean {
  if (rec.is_error === true || rec.isError === true) return false;
  const status = readNonEmptyString(rec.status)?.toLowerCase();
  if (status && ASYNC_ACK_STATUSES.has(status)) return true;
  const textCandidate = pickFirstStringField(rec, ['result', 'finalOutput', 'output', 'stdout', 'message', 'text']);
  if (textCandidate && isAsyncDispatchAckText(textCandidate)) return true;
  return rec.content !== undefined && isAsyncDispatchAckOutput(rec.content);
}

export function isAsyncDispatchAckOutput(rawOutput: unknown): boolean {
  if (rawOutput === undefined || rawOutput === null) return false;
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim();
    if (!trimmed) return false;
    const parsed = tryParseJsonRecord(trimmed);
    return parsed ? isAsyncDispatchAckRecord(parsed) : isAsyncDispatchAckText(trimmed);
  }
  if (Array.isArray(rawOutput)) {
    const text = extractTextContent(rawOutput).trim();
    return text ? isAsyncDispatchAckOutput(text) : false;
  }
  const rec = asPlainRecord(rawOutput);
  return rec ? isAsyncDispatchAckRecord(rec) : false;
}

export function isSendMessageTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  return lower === 'send_message' || lower === 'sendmessage';
}

function pickFirstStringField(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = readNonEmptyString(args[key]);
    if (val) return val;
  }
  return undefined;
}

export function extractSendMessageFields(args: Record<string, unknown>): {
  recipient?: string;
  message?: string;
} {
  return {
    recipient: pickFirstStringField(args, SEND_MESSAGE_RECIPIENT_KEYS),
    message: pickFirstStringField(args, SEND_MESSAGE_BODY_KEYS),
  };
}

function isNonEmptyTextBlock(item: unknown): boolean {
  const rec = asPlainRecord(item);
  if (!rec) return false;
  if (rec.type === 'text' && readNonEmptyString(rec.text)) return true;
  const nested = asPlainRecord(rec.content);
  return Boolean(nested && nested.type === 'text' && readNonEmptyString(nested.text));
}

function hasOutputFieldsInRecord(rec: Record<string, unknown>): boolean {
  if (
    readNonEmptyString(rec.result) ??
    readNonEmptyString(rec.finalOutput) ??
    readNonEmptyString(rec.output) ??
    readNonEmptyString(rec.stdout) ??
    readNonEmptyString(rec.text)
  ) {
    return true;
  }
  if (Array.isArray(rec.content)) return rec.content.some(isNonEmptyTextBlock);
  return isNonEmptyTextBlock(rec) || isNonEmptyTextBlock(rec.content);
}

function hasStringSubagentOutput(rawOutput: string): boolean {
  const trimmed = rawOutput.trim();
  if (!trimmed) return false;
  if (!trimmed.startsWith('{')) return true;
  try {
    const parsed = asPlainRecord(JSON.parse(trimmed));
    return parsed ? hasOutputFieldsInRecord(parsed) : true;
  } catch {
    return true;
  }
}

function hasObjectSubagentOutput(rawOutput: unknown): boolean {
  const cliMeta = parseCliJsonOutput(rawOutput);
  if (cliMeta && readNonEmptyString(cliMeta.finalOutput)) return true;
  if (Array.isArray(rawOutput)) return rawOutput.some(isNonEmptyTextBlock);
  const rec = asPlainRecord(rawOutput);
  return rec ? hasOutputFieldsInRecord(rec) : false;
}

export function hasFinalSubagentOutput(subagent: SubagentTrajectory, rawOutput: unknown): boolean {
  if (isAsyncDispatchAckOutput(rawOutput)) return false;
  if (readNonEmptyString(subagent.finalOutput) ?? readNonEmptyString(subagent.textBuffer)) return true;
  if (rawOutput === undefined || rawOutput === null) return false;
  return typeof rawOutput === 'string'
    ? hasStringSubagentOutput(rawOutput)
    : hasObjectSubagentOutput(rawOutput);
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

function detectNativeAgySeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult {
  const subagentType =
    pickFirstStringField(call.arguments, ['Role', 'role', 'TypeName', 'typeName', 'AgentName', 'agentName', 'subagent_type', 'subagentType', 'name']) ??
    'subagent';
  const description = pickFirstStringField(call.arguments, ['Description', 'description', 'TaskName', 'taskName', 'title']);
  const prompt = pickFirstStringField(call.arguments, ['Prompt', 'prompt', 'Task', 'task', 'instructions']);
  const model = pickFirstStringField(call.arguments, ['Model', 'model', 'requestedModel']);
  const agentId = pickFirstStringField(call.arguments, ['agentId', 'conversationId', 'sessionId']);
  return {
    subagent: {
      ...(agentId ? { agentId } : {}),
      subagentType,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'agy',
      depth,
      status: 'running',
      startedAt: now,
    },
  };
}

function detectCliAgySeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult | undefined {
  const cli = detectCliSubagentCommand(call.arguments, ['CommandLine', 'command', 'cmd']);
  if (!cli) return undefined;
  return {
    subagent: {
      ...(cli.resumeSessionId ? { agentId: cli.resumeSessionId } : {}),
      subagentType: cli.subagentType,
      description: cli.description,
      prompt: cli.prompt,
      ...(cli.model ? { model: cli.model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'claude-code',
      depth,
      status: 'running',
      startedAt: now,
    },
    ...(cli.redirectOutputPath ? { redirectOutputPath: cli.redirectOutputPath } : {}),
  };
}

export function detectAgySubagentSeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult | undefined {
  const lower = call.toolName.toLowerCase();
  if (AGY_SUBAGENT_TOOLS.has(lower)) return detectNativeAgySeed(call, now, depth, parentToolCallId);
  if (AGY_COMMAND_TOOLS.has(lower)) return detectCliAgySeed(call, now, depth, parentToolCallId);
  return undefined;
}

export function withRedirectOutputPath(
  args: Record<string, unknown>,
  redirectOutputPath?: string,
): Record<string, unknown> {
  if (!redirectOutputPath || readNonEmptyString(args.redirectOutputPath)) return { ...args };
  return { ...args, redirectOutputPath };
}

export function cloneRootCall(call: NormalizedToolCall): NormalizedToolCall {
  return {
    ...call,
    arguments: { ...call.arguments },
    ...(call.subagent ? { subagent: cloneSubagent(call.subagent) } : {}),
  };
}
