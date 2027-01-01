/**
 * Purpose: Live parser for in-progress and completed Claude Code CLI JSONL session logs and redirect JSON results.
 * Context: Reads partial-EOF-tolerant JSONL trajectories including thinking, in-flight toolCalls, nested subagents, and final output.
 * Exports/Usage: Export ClaudeCliSubagentSessionSnapshot, readClaudeJsonlHeadSummary, parseClaudeCliJsonlLive, and buildRedirectJsonSnapshot.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ./claude-subagent.ts, and ./tool-normalize.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedToolCall, SubagentChildToolCall, SubagentTrajectory } from '@multiagent/agent-bridge/contracts';
import { loadClaudeSubagentTrajectory, parseTaskNotificationBlocks } from './claude-subagent.ts';
import { normalizeToolCall, truncateToolOutput } from './tool-normalize.ts';

export interface ClaudeCliSubagentSessionSnapshot {
  available: boolean;
  source?: 'jsonl' | 'redirect_json';
  reason?: string;
  sessionId?: string;
  filePath?: string;
  mtimeMs?: number;
  isLikelyRunning: boolean;
  status: 'pending' | 'running' | 'completed' | 'failed';
  model?: string;
  agentType?: string;
  prompt?: string;
  thinking?: string;
  toolCalls: SubagentChildToolCall[];
  finalOutput?: string;
  durationMs?: number;
  turnCount: number;
}

export interface ClaudeJsonlHeadSummary {
  filePath: string;
  sessionId: string;
  mtimeMs: number;
  agentSetting?: string;
  promptText?: string;
  firstTimestampMs?: number;
}

export interface RedirectJsonPayload {
  session_id?: string;
  result?: unknown;
  is_error?: boolean;
  duration_ms?: number;
}

interface RawBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface RawLine {
  type?: string;
  subtype?: string;
  operation?: string;
  content?: unknown;
  isMeta?: boolean;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  is_error?: boolean;
  result?: unknown;
  duration_ms?: number;
  sessionId?: string;
  timestamp?: string;
  requestedModel?: string;
  agentSetting?: string;
  agent?: string;
  name?: string;
  toolUseResult?: unknown;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    stop_reason?: string | null;
    content?: string | RawBlock[];
  };
}

interface LiveAcc {
  sessionId: string;
  agentType?: string;
  model?: string;
  prompt?: string;
  thinkingParts: string[];
  finalOutput?: string;
  toolCalls: NormalizedToolCall[];
  pendingById: Map<string, NormalizedToolCall>;
  childSubagents: Map<string, SubagentTrajectory>;
  subagentsByAgentId: Map<string, NormalizedToolCall>;
  seenAssistantIds: Set<string>;
  turnCount: number;
  firstTimestampMs?: number;
  lastTimestampMs?: number;
  resultDurationMs?: number;
  hasSessionError: boolean;
  lastMeaningfulType?: string;
  lastSubtype?: string;
  lastAssistantStopReason?: string | null;
  lastAssistantHadText: boolean;
  entryCount: number;
}

const HEAD_READ_BYTES = 16 * 1024;
const MAX_THINKING_CHARS = 40_000;
const RUNNING_MTIME_WINDOW_MS = 15_000;
const PENDING_TOOL_MTIME_WINDOW_MS = 120_000;

function readTrimmedString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === 'object' && (item as RawBlock).type === 'text') {
      const text = readTrimmedString((item as RawBlock).text);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n\n').trim();
}

function extractToolResultText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : JSON.stringify(item))).filter(Boolean).join('\n');
  }
  return raw === undefined || raw === null ? '' : JSON.stringify(raw);
}

function parseLineSafe(line: string): RawLine | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as RawLine;
    return parsed.isSidechain === true ? undefined : parsed;
  } catch { return undefined; }
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  return Number.isNaN(ms) ? undefined : ms;
}

function extractAgentSetting(entry: RawLine): string | undefined {
  if (entry.type !== 'agent-setting') return undefined;
  return readTrimmedString(entry.agentSetting) ?? readTrimmedString(entry.agent) ?? readTrimmedString(entry.name);
}

export function readClaudeJsonlHeadSummary(filePath: string): ClaudeJsonlHeadSummary | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.size === 0) return undefined;
  const buf = Buffer.alloc(Math.min(stat.size, HEAD_READ_BYTES));
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const stem = path.basename(filePath, '.jsonl');
  const summary: ClaudeJsonlHeadSummary = { filePath, sessionId: stem, mtimeMs: stat.mtimeMs };
  for (const line of buf.toString('utf8').split('\n')) {
    const entry = parseLineSafe(line);
    if (!entry) continue;
    summary.sessionId = readTrimmedString(entry.sessionId) ?? summary.sessionId;
    const ts = parseTimestampMs(entry.timestamp);
    if (ts !== undefined && summary.firstTimestampMs === undefined) summary.firstTimestampMs = ts;
    const agent = extractAgentSetting(entry);
    if (agent && !summary.agentSetting) summary.agentSetting = agent;
    if (!summary.promptText) summary.promptText = extractPromptFromEntry(entry);
  }
  return summary;
}

function extractPromptFromEntry(entry: RawLine): string | undefined {
  if (entry.type === 'queue-operation' && entry.operation === 'enqueue') {
    return readTrimmedString(entry.content);
  }
  if (entry.type === 'user' && !entry.isMeta) {
    const text = extractTextContent(entry.message?.content);
    return text || undefined;
  }
  return undefined;
}

function attachNestedSubagent(
  call: NormalizedToolCall,
  blockContent: unknown,
  toolUseResult: unknown,
  sessionFilePath: string,
  acc: LiveAcc,
  isError: boolean,
): void {
  const tur =
    toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult)
      ? (toolUseResult as Record<string, unknown>)
      : undefined;
  const agentId = readTrimmedString(tur?.agentId) ?? extractNestedAgentIdFromText(extractToolResultText(blockContent), call.toolName);
  const isSubagent = call.toolName === 'Agent' || call.toolName === 'Task' || Boolean(readTrimmedString(tur?.agentId));
  if (!isSubagent || !agentId) return;
  const status = readTrimmedString(tur?.status);
  const trajectory = loadClaudeSubagentTrajectory(sessionFilePath, agentId, {
    subagentType: readTrimmedString(call.arguments.subagent_type) ?? readTrimmedString(call.arguments.subagentType),
    description: readTrimmedString(tur?.description) ?? readTrimmedString(call.arguments.description),
    model: readTrimmedString(tur?.resolvedModel) ?? readTrimmedString(call.arguments.model),
    status,
  });
  acc.childSubagents.set(call.toolCallId, trajectory);
  acc.subagentsByAgentId.set(agentId, call);
  if (status === 'async_launched' && !isError && trajectory.status !== 'completed') {
    call.status = 'running';
  }
}

function extractNestedAgentIdFromText(rawText: string, toolName: string): string | undefined {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return readTrimmedString(parsed.agentId) ?? readTrimmedString(parsed.session_id);
    } catch {
      // Ignore non-JSON tool result text.
    }
  }
  if (toolName === 'Agent' || toolName === 'Task') {
    const match = /\bagentId["']?\s*[:=]\s*["']?([A-Za-z0-9_-]+)/.exec(trimmed);
    return match?.[1];
  }
  return undefined;
}

function applyAssistantEntry(entry: RawLine, acc: LiveAcc, stepIdx: number): void {
  const model = readTrimmedString(entry.message?.model) ?? readTrimmedString(entry.requestedModel);
  if (model) acc.model = model;
  const msgId = readTrimmedString(entry.message?.id);
  if (!msgId || !acc.seenAssistantIds.has(msgId)) {
    if (msgId) acc.seenAssistantIds.add(msgId);
    acc.turnCount += 1;
  }
  acc.lastMeaningfulType = 'assistant';
  acc.lastAssistantStopReason = entry.message?.stop_reason;
  acc.lastAssistantHadText = false;
  const content = entry.message?.content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed) {
      acc.finalOutput = trimmed;
      acc.lastAssistantHadText = true;
    }
    return;
  }
  if (!Array.isArray(content)) return;
  for (let i = 0; i < content.length; i += 1) {
    applyAssistantBlock(content[i], acc, stepIdx, i);
  }
}

function applyAssistantBlock(block: RawBlock | undefined, acc: LiveAcc, stepIdx: number, blockIdx: number): void {
  if (!block) return;
  if (block.type === 'thinking') {
    const thinking = readTrimmedString(block.thinking);
    if (thinking) acc.thinkingParts.push(thinking);
  } else if (block.type === 'text') {
    const text = readTrimmedString(block.text);
    if (text) {
      acc.finalOutput = text;
      acc.lastAssistantHadText = true;
    }
  } else if (block.type === 'tool_use' && typeof block.name === 'string') {
    const id = readTrimmedString(block.id) ?? `claude_${stepIdx}_${blockIdx}`;
    const call = normalizeToolCall({ toolCallId: id, rawName: block.name, rawArgs: block.input, status: 'running' });
    acc.toolCalls.push(call);
    acc.pendingById.set(id, call);
  }
}

function applyUserEntry(entry: RawLine, acc: LiveAcc, filePath: string): void {
  if (!acc.prompt && !entry.isMeta) {
    const userText = extractTextContent(entry.message?.content);
    if (userText) acc.prompt = userText;
  }
  const content = entry.message?.content;
  if (!Array.isArray(content)) {
    if (!entry.isMeta && extractTextContent(content)) acc.lastMeaningfulType = 'user';
    return;
  }
  let sawToolResult = false;
  for (const block of content) {
    if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
    sawToolResult = true;
    const call = acc.pendingById.get(block.tool_use_id);
    if (!call) continue;
    const isError = block.is_error === true;
    call.output = truncateToolOutput(extractToolResultText(block.content));
    call.status = isError ? 'failed' : 'completed';
    acc.pendingById.delete(block.tool_use_id);
    attachNestedSubagent(call, block.content, entry.toolUseResult, filePath, acc, isError);
  }
  acc.lastMeaningfulType = sawToolResult ? 'tool_result' : 'user';
  applyNotificationsIfPresent(content, acc);
}

function applyNotificationsIfPresent(content: readonly RawBlock[], acc: LiveAcc): void {
  const rawText = extractTextContent([...content]);
  if (!rawText) return;
  const parsed = parseTaskNotificationBlocks(rawText);
  for (const notif of parsed.notifications) {
    const call = acc.subagentsByAgentId.get(notif.taskId);
    if (!call) continue;
    const status = notif.status === 'failed' || notif.status === 'error' ? 'failed' : notif.status === 'completed' ? 'completed' : 'running';
    call.status = status;
    const sub = call.subagent ?? { agentId: notif.taskId };
    sub.status = status;
    if (!sub.finalOutput && (notif.result || notif.summary)) sub.finalOutput = truncateToolOutput(notif.result || notif.summary || '');
    call.subagent = sub;
  }
}

function applyEntry(entry: RawLine, acc: LiveAcc, filePath: string, idx: number): void {
  acc.entryCount += 1;
  acc.sessionId = readTrimmedString(entry.sessionId) ?? acc.sessionId;
  const ts = parseTimestampMs(entry.timestamp);
  if (ts !== undefined) {
    if (acc.firstTimestampMs === undefined) acc.firstTimestampMs = ts;
    acc.lastTimestampMs = ts;
  }
  const agent = extractAgentSetting(entry);
  if (agent) acc.agentType = agent;
  if (entry.type === 'queue-operation' && entry.operation === 'enqueue' && !acc.prompt) {
    acc.prompt = readTrimmedString(entry.content);
  } else if (entry.type === 'assistant') {
    applyAssistantEntry(entry, acc, idx);
  } else if (entry.type === 'user') {
    applyUserEntry(entry, acc, filePath);
  } else if (entry.type === 'result' || entry.type === 'system' || entry.type === 'error') {
    applyTerminalOrErrorEntry(entry, acc);
  }
}

function applyTerminalOrErrorEntry(entry: RawLine, acc: LiveAcc): void {
  acc.lastMeaningfulType = entry.type;
  acc.lastSubtype = entry.subtype;
  if (entry.isApiErrorMessage || entry.type === 'error' || entry.is_error === true) {
    acc.hasSessionError = true;
  }
  if (entry.type === 'result') {
    if (typeof entry.duration_ms === 'number') acc.resultDurationMs = entry.duration_ms;
    const text = readTrimmedString(entry.result);
    if (text) acc.finalOutput = text;
    if (acc.turnCount === 0) acc.turnCount = 1;
  }
}

function toChildToolCall(call: NormalizedToolCall, children: ReadonlyMap<string, SubagentTrajectory>): SubagentChildToolCall {
  const output = typeof call.output === 'string' ? call.output : call.output !== undefined ? JSON.stringify(call.output) : undefined;
  const subagent = children.get(call.toolCallId);
  return {
    toolCallId: call.toolCallId,
    canonicalName: call.canonicalName,
    kind: call.kind,
    ...(call.serverName ? { serverName: call.serverName } : {}),
    toolName: call.toolName,
    ...(call.summary ? { summary: call.summary } : {}),
    arguments: call.arguments,
    status: call.status,
    ...(output !== undefined ? { output } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

function computeIsTerminal(acc: LiveAcc): boolean {
  if (acc.lastMeaningfulType === 'result') return true;
  if (acc.lastMeaningfulType === 'system' && acc.lastSubtype === 'stop_hook_summary') return true;
  return Boolean(acc.lastMeaningfulType === 'assistant' && acc.lastAssistantStopReason === 'end_turn' && acc.lastAssistantHadText && acc.pendingById.size === 0);
}

function computeStatus(acc: LiveAcc, isLikelyRunning: boolean, isTerminal: boolean): 'pending' | 'running' | 'completed' | 'failed' {
  if (acc.hasSessionError) return 'failed';
  if (isLikelyRunning) return 'running';
  return acc.finalOutput || isTerminal ? 'completed' : 'pending';
}

function buildLiveSnapshot(filePath: string, mtimeMs: number, acc: LiveAcc, nowMs: number): ClaudeCliSubagentSessionSnapshot {
  const ageMs = Math.max(0, nowMs - mtimeMs);
  const isTerminal = computeIsTerminal(acc);
  const isLikelyRunning = (ageMs < RUNNING_MTIME_WINDOW_MS && !isTerminal) || (acc.pendingById.size > 0 && ageMs < PENDING_TOOL_MTIME_WINDOW_MS);
  const thinking = acc.thinkingParts.join('\n\n').trim();
  const durationMs =
    acc.resultDurationMs ??
    (acc.firstTimestampMs !== undefined && acc.lastTimestampMs !== undefined ? Math.max(0, acc.lastTimestampMs - acc.firstTimestampMs) : undefined);
  return {
    available: true,
    source: 'jsonl',
    sessionId: acc.sessionId,
    filePath,
    mtimeMs,
    isLikelyRunning,
    status: computeStatus(acc, isLikelyRunning, isTerminal),
    ...(acc.model ? { model: acc.model } : {}),
    ...(acc.agentType ? { agentType: acc.agentType } : {}),
    ...(acc.prompt ? { prompt: acc.prompt } : {}),
    ...(thinking ? { thinking: truncateToolOutput(thinking, MAX_THINKING_CHARS) } : {}),
    toolCalls: acc.toolCalls.map((c) => toChildToolCall(c, acc.childSubagents)),
    ...(acc.finalOutput ? { finalOutput: acc.finalOutput } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    turnCount: acc.turnCount,
  };
}

export function parseClaudeCliJsonlLive(filePath: string, options?: { agentType?: string; nowMs?: number }): ClaudeCliSubagentSessionSnapshot | undefined {
  let stat: fs.Stats;
  let rawText: string;
  try {
    stat = fs.statSync(filePath);
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch { return undefined; }
  const acc: LiveAcc = {
    sessionId: path.basename(filePath, '.jsonl'), agentType: options?.agentType, thinkingParts: [], toolCalls: [],
    pendingById: new Map(), childSubagents: new Map(), subagentsByAgentId: new Map(), seenAssistantIds: new Set(),
    turnCount: 0, hasSessionError: false, lastAssistantHadText: false, entryCount: 0,
  };
  const lines = rawText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const entry = parseLineSafe(lines[i]);
    if (entry) applyEntry(entry, acc, filePath, i);
  }
  return acc.entryCount === 0 ? undefined : buildLiveSnapshot(filePath, stat.mtimeMs, acc, options?.nowMs ?? Date.now());
}

export function buildRedirectJsonSnapshot(filePath: string, mtimeMs: number, payload: RedirectJsonPayload, agentType?: string): ClaudeCliSubagentSessionSnapshot {
  const sessionId = readTrimmedString(payload.session_id);
  const resultText = typeof payload.result === 'string' ? payload.result : payload.result !== undefined && payload.result !== null ? JSON.stringify(payload.result) : '';
  return {
    available: true,
    source: 'redirect_json',
    ...(sessionId ? { sessionId } : {}),
    filePath,
    mtimeMs,
    isLikelyRunning: false,
    status: payload.is_error === true ? 'failed' : 'completed',
    ...(agentType ? { agentType } : {}),
    toolCalls: [],
    finalOutput: resultText,
    ...(typeof payload.duration_ms === 'number' ? { durationMs: payload.duration_ms } : {}),
    turnCount: 1,
  };
}
