/**
 * Purpose: Parses Claude Code subagent JSONL trajectories and <task-notification> handoff blocks.
 * Context: Resolves subagents/agent-<id>.jsonl and subagents/workflows/<workflowId>/agent-<id>.jsonl without dropping isSidechain entries.
 * Exports/Usage: Export loadClaudeSubagentTrajectory and parseTaskNotificationBlocks from './claude-subagent.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ./tool-normalize.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '@multiagent/agent-bridge/contracts';
import { normalizeToolCall, truncateToolOutput } from './tool-normalize.ts';

interface RawSubagentBlock {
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

interface RawSubagentLine {
  type?: string;
  timestamp?: string;
  requestedModel?: string;
  toolUseResult?: unknown;
  message?: {
    role?: string;
    model?: string;
    content?: string | RawSubagentBlock[];
  };
}

export interface LoadClaudeSubagentOptions {
  readonly subagentType?: string;
  readonly description?: string;
  readonly model?: string;
  readonly status?: string;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly parentToolCallId?: string;
  readonly visited?: ReadonlySet<string>;
}

export interface ParsedTaskNotification {
  readonly taskId: string;
  readonly status: string;
  readonly summary?: string;
  readonly result?: string;
}

export interface ParsedTaskNotificationsResult {
  readonly notifications: readonly ParsedTaskNotification[];
  readonly remainingText: string;
}

function isSafeAgentId(agentId: string): boolean {
  return Boolean(agentId) && !agentId.includes('/') && !agentId.includes('\\') && !agentId.includes('..');
}

export function resolveClaudeSubagentPath(sessionFilePath: string, agentId: string): string | undefined {
  if (!isSafeAgentId(agentId)) return undefined;
  const sessionDir = path.dirname(sessionFilePath);
  const fileName = path.basename(sessionFilePath);
  const sessionId = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length) : fileName;
  const subagentsDir = path.join(sessionDir, sessionId, 'subagents');
  const directPath = path.join(subagentsDir, `agent-${agentId}.jsonl`);
  if (fs.existsSync(directPath)) return directPath;
  const workflowsDir = path.join(subagentsDir, 'workflows');
  if (!fs.existsSync(workflowsDir)) return undefined;
  for (const entry of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(workflowsDir, entry.name, `agent-${agentId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function extractResultText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : JSON.stringify(item)))
      .filter(Boolean)
      .join('\n');
  }
  if (raw === undefined || raw === null) return '';
  return JSON.stringify(raw);
}

const DEFAULT_MAX_SUBAGENT_DEPTH = 5;

function toChildToolCall(
  call: NormalizedToolCall,
  childSubagents: ReadonlyMap<string, SubagentTrajectory>,
): SubagentChildToolCall {
  const output =
    typeof call.output === 'string'
      ? call.output
      : call.output !== undefined
        ? JSON.stringify(call.output)
        : undefined;
  const subagent = childSubagents.get(call.toolCallId);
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

interface SubagentAccumulator {
  startedAt?: string;
  completedAt?: string;
  model?: string;
  thinkingParts: string[];
  finalOutput?: string;
  toolCalls: NormalizedToolCall[];
  pendingById: Map<string, NormalizedToolCall>;
  childSubagents: Map<string, SubagentTrajectory>;
  hasError: boolean;
}

interface RecursiveLoadCtx {
  readonly sessionFilePath: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly visited: Set<string>;
}

function readOptionalStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractNestedAgentId(rawText: string, toolName: string): string | undefined {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const id = readOptionalStr(parsed.agentId) ?? readOptionalStr(parsed.session_id);
      if (id) return id;
    } catch {
      // Ignore non-JSON tool result text.
    }
  }
  if (toolName === 'Agent' || toolName === 'Task') {
    const match = /\bagentId["']?\s*[:=]\s*["']?([A-Za-z0-9_-]+)/.exec(trimmed);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function maybeLoadNestedSubagent(
  call: NormalizedToolCall,
  blockContent: unknown,
  toolUseResult: unknown,
  ctx: RecursiveLoadCtx,
): SubagentTrajectory | undefined {
  const tur = toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult)
    ? (toolUseResult as Record<string, unknown>)
    : undefined;
  const nestedId = readOptionalStr(tur?.agentId) ?? extractNestedAgentId(extractResultText(blockContent), call.toolName);
  const isSubagentTool = call.toolName === 'Agent' || call.toolName === 'Task' || Boolean(readOptionalStr(tur?.agentId));
  if (!isSubagentTool || !nestedId) return undefined;
  if (ctx.depth >= ctx.maxDepth || ctx.visited.has(nestedId)) return undefined;
  const subagentType = readOptionalStr(call.arguments.subagent_type) ?? readOptionalStr(call.arguments.subagentType);
  const description = readOptionalStr(tur?.description) ?? readOptionalStr(call.arguments.description);
  const model = readOptionalStr(tur?.resolvedModel) ?? readOptionalStr(call.arguments.model);
  const status = readOptionalStr(tur?.status);
  return loadClaudeSubagentTrajectory(ctx.sessionFilePath, nestedId, {
    subagentType,
    description,
    model,
    status,
    depth: ctx.depth + 1,
    maxDepth: ctx.maxDepth,
    parentToolCallId: call.toolCallId,
    visited: ctx.visited,
  });
}

function applySubagentAssistant(entry: RawSubagentLine, acc: SubagentAccumulator, stepIdx: number): void {
  const model = entry.message?.model?.trim() || entry.requestedModel?.trim();
  if (model) acc.model = model;
  const content = entry.message?.content;
  if (typeof content === 'string') {
    if (content.trim()) acc.finalOutput = content.trim();
    return;
  }
  if (!Array.isArray(content)) return;
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
      acc.thinkingParts.push(block.thinking.trim());
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      acc.finalOutput = block.text.trim();
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const id = block.id?.trim() || `sub_${stepIdx}_${i}`;
      const call = normalizeToolCall({ toolCallId: id, rawName: block.name, rawArgs: block.input, status: 'pending' });
      acc.toolCalls.push(call);
      acc.pendingById.set(id, call);
    }
  }
}

function applySubagentUser(entry: RawSubagentLine, acc: SubagentAccumulator, ctx: RecursiveLoadCtx): void {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
    const call = acc.pendingById.get(block.tool_use_id);
    if (!call) continue;
    call.output = truncateToolOutput(extractResultText(block.content));
    call.status = block.is_error === true ? 'failed' : 'completed';
    if (block.is_error === true) acc.hasError = true;
    acc.pendingById.delete(block.tool_use_id);
    const nested = maybeLoadNestedSubagent(call, block.content, entry.toolUseResult, ctx);
    if (nested) acc.childSubagents.set(call.toolCallId, nested);
  }
}

function resolveSubagentStatus(
  acc: SubagentAccumulator,
  hintStatus?: string,
): 'pending' | 'running' | 'completed' | 'failed' {
  if (hintStatus === 'failed' || hintStatus === 'error') return 'failed';
  if (acc.finalOutput || acc.toolCalls.some((c) => c.status === 'completed')) return 'completed';
  if (acc.hasError) return 'failed';
  if (hintStatus === 'completed') return 'completed';
  return 'running';
}

function computeSubagentDurationMs(startedAt?: string, completedAt?: string): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return Math.max(0, end - start);
}

function buildSubagentTrajectory(
  agentId: string,
  options: LoadClaudeSubagentOptions,
  acc: SubagentAccumulator,
  depth: number,
): SubagentTrajectory {
  const thinking = acc.thinkingParts.join('\n\n').trim();
  const durationMs = computeSubagentDurationMs(acc.startedAt, acc.completedAt);
  const model = acc.model ?? options.model;
  return {
    agentId,
    ...(options.subagentType ? { subagentType: options.subagentType } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(model ? { model } : {}),
    ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
    harness: 'claude-code',
    depth,
    status: resolveSubagentStatus(acc, options.status),
    ...(acc.startedAt ? { startedAt: acc.startedAt } : {}),
    ...(acc.completedAt ? { completedAt: acc.completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(thinking ? { thinking: truncateToolOutput(thinking) } : {}),
    ...(acc.finalOutput ? { finalOutput: truncateToolOutput(acc.finalOutput) } : {}),
    ...(acc.toolCalls.length > 0
      ? { toolCalls: acc.toolCalls.map((call) => toChildToolCall(call, acc.childSubagents)) }
      : {}),
  };
}

function buildFallbackSubagent(
  agentId: string,
  options: LoadClaudeSubagentOptions,
  depth: number,
): SubagentTrajectory {
  const fallbackStatus =
    options.status === 'failed' || options.status === 'error'
      ? 'failed'
      : options.status === 'completed'
        ? 'completed'
        : 'running';
  return {
    agentId,
    ...(options.subagentType ? { subagentType: options.subagentType } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
    harness: 'claude-code',
    depth,
    status: fallbackStatus,
  };
}

export function loadClaudeSubagentTrajectory(
  sessionFilePath: string,
  agentId: string,
  options: LoadClaudeSubagentOptions = {},
): SubagentTrajectory {
  const depth = options.depth ?? 1;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
  const visited = new Set(options.visited);
  if (depth > maxDepth || visited.has(agentId)) {
    return buildFallbackSubagent(agentId, options, depth);
  }
  const subagentPath = resolveClaudeSubagentPath(sessionFilePath, agentId);
  if (!subagentPath || visited.has(subagentPath)) {
    return buildFallbackSubagent(agentId, options, depth);
  }
  visited.add(agentId);
  visited.add(subagentPath);
  const ctx: RecursiveLoadCtx = { sessionFilePath, depth, maxDepth, visited };
  const acc: SubagentAccumulator = {
    thinkingParts: [],
    toolCalls: [],
    pendingById: new Map(),
    childSubagents: new Map(),
    hasError: false,
  };
  const lines = fs.readFileSync(subagentPath, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let entry: RawSubagentLine;
    try {
      entry = JSON.parse(trimmed) as RawSubagentLine;
    } catch {
      continue;
    }
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (typeof entry.timestamp === 'string' && entry.timestamp.trim()) {
      if (!acc.startedAt) acc.startedAt = entry.timestamp.trim();
      acc.completedAt = entry.timestamp.trim();
    }
    if (entry.type === 'assistant') applySubagentAssistant(entry, acc, i);
    else applySubagentUser(entry, acc, ctx);
  }
  return buildSubagentTrajectory(agentId, options, acc, depth);
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = re.exec(block);
  if (!match) return undefined;
  const trimmed = match[1].trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseTaskNotificationBlocks(text: string): ParsedTaskNotificationsResult {
  const notifications: ParsedTaskNotification[] = [];
  const blockRe = /<task-notification>([\s\S]*?)<\/task-notification>/gi;
  const remainingText = text
    .replace(blockRe, (_full, inner: string) => {
      const taskId = extractXmlTag(inner, 'task-id');
      if (taskId) {
        const status = extractXmlTag(inner, 'status') ?? 'completed';
        const summary = extractXmlTag(inner, 'summary');
        const result = extractXmlTag(inner, 'result');
        notifications.push({
          taskId,
          status,
          ...(summary !== undefined ? { summary } : {}),
          ...(result !== undefined ? { result } : {}),
        });
      }
      return '';
    })
    .trim();
  return { notifications, remainingText };
}
