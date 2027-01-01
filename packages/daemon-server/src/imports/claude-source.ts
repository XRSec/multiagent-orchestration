/**
 * Purpose: Lock-free Claude Code session scanner and full trajectory parser.
 * Context: Scans ~/.claude/projects/<project>/<sessionId>.jsonl skipping subagents, tool-results, and sidechains.
 * Exports/Usage: Export scanClaudeCandidates and parseClaudeSession from './claude-source.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./types.ts, and ./tool-normalize.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import {
  loadClaudeSubagentTrajectory,
  parseTaskNotificationBlocks,
  type ParsedTaskNotification,
} from './claude-subagent.ts';
import { normalizeToolCall, truncateToolOutput } from './tool-normalize.ts';
import type {
  ImportCandidateSummary,
  MessageTrajectoryMeta,
  ParsedImportedMessage,
  ParsedSessionBundle,
} from './types.ts';

interface RawClaudeBlock {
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

interface RawClaudeLine {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  cwd?: string;
  timestamp?: string;
  customTitle?: string;
  aiTitle?: string;
  agentSetting?: string;
  agent?: string;
  name?: string;
  toolUseResult?: unknown;
  message?: {
    role?: string;
    model?: string;
    content?: string | RawClaudeBlock[];
  };
}

export interface InternalClaudeCandidate {
  readonly summary: ImportCandidateSummary;
  readonly filePath: string;
}

interface ClaudeTurnDraft {
  startedAt?: string;
  completedAt?: string;
  model?: string;
  stepCount: number;
  thinkingParts: string[];
  contentParts: string[];
  toolCalls: NormalizedToolCall[];
  pendingById: Map<string, NormalizedToolCall>;
}

function extractTextFromBlocks(content: string | RawClaudeBlock[] | undefined): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

function extractToolResultText(raw: unknown): string {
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

function listClaudeSessionFiles(claudeProjectsDir: string): Array<{ filePath: string; externalId: string }> {
  if (!fs.existsSync(claudeProjectsDir)) return [];
  const results: Array<{ filePath: string; externalId: string }> = [];
  for (const projectEntry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    if (projectEntry.name === 'subagents' || projectEntry.name === 'tool-results') continue;
    const projectDir = path.join(claudeProjectsDir, projectEntry.name);
    for (const fileEntry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
      results.push({
        filePath: path.join(projectDir, fileEntry.name),
        externalId: fileEntry.name.slice(0, -'.jsonl'.length),
      });
    }
  }
  return results;
}

function parseRawClaudeLine(line: string): RawClaudeLine | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const entry = JSON.parse(trimmed) as unknown;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const record = entry as RawClaudeLine;
    return record.isSidechain === true ? undefined : record;
  } catch {
    return undefined;
  }
}

function readClaudeJsonlLines(filePath: string): string[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const hasTrailingNewline = raw.endsWith('\n') || raw.endsWith('\r');
  if (!hasTrailingNewline && lines.length > 0) {
    const lastLine = lines[lines.length - 1]!.trim();
    if (lastLine.length > 0 && !parseRawClaudeLine(lastLine)) {
      lines.pop();
    }
  }
  return lines;
}

function extractClaudeAgentSetting(entry: RawClaudeLine): string | undefined {
  if (entry.type !== 'agent-setting') return undefined;
  const raw = entry.agentSetting ?? entry.agent ?? entry.name;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

function summarizeClaudeFile(
  filePath: string,
  externalId: string,
  importedExternalIds?: ReadonlyMap<string, string>,
): InternalClaudeCandidate | undefined {
  const stat = fs.statSync(filePath);
  const state = { customTitle: '', aiTitle: '', firstUser: '', cwd: '', detectedAgent: null as string | null, model: null as string | null, steps: 0, ts: '' };
  for (const line of readClaudeJsonlLines(filePath)) {
    const entry = parseRawClaudeLine(line);
    if (!entry) continue;
    if (typeof entry.cwd === 'string' && entry.cwd.trim()) state.cwd = entry.cwd.trim();
    if (typeof entry.timestamp === 'string' && entry.timestamp.trim()) state.ts = entry.timestamp.trim();
    const agentSetting = extractClaudeAgentSetting(entry);
    if (agentSetting) state.detectedAgent = agentSetting;
    if (entry.type === 'custom-title' && entry.customTitle?.trim()) state.customTitle = entry.customTitle.trim();
    else if (entry.type === 'ai-title' && entry.aiTitle?.trim()) state.aiTitle = entry.aiTitle.trim();
    else if (entry.type === 'user' && !entry.isMeta) {
      state.steps += 1;
      if (!state.firstUser) state.firstUser = extractTextFromBlocks(entry.message?.content).split('\n')[0].slice(0, 120);
    } else if (entry.type === 'assistant') {
      state.steps += 1;
      if (entry.message?.model?.trim()) state.model = entry.message.model.trim();
    }
  }
  if (state.steps === 0) return undefined;
  const importedConvId = importedExternalIds?.get(externalId.toLowerCase());
  return {
    filePath,
    summary: {
      source: 'claude',
      externalId,
      title: state.customTitle || state.aiTitle || state.firstUser || externalId,
      cwd: state.cwd,
      detectedAgent: state.detectedAgent,
      model: state.model,
      stepCount: state.steps,
      updatedAt: state.ts || new Date(stat.mtimeMs).toISOString(),
      alreadyImported: Boolean(importedConvId),
      ...(importedConvId ? { importedConversationId: importedConvId } : {}),
    },
  };
}

export function scanClaudeCandidates(
  claudeProjectsDir: string,
  importedExternalIds?: ReadonlyMap<string, string>,
): InternalClaudeCandidate[] {
  const files = listClaudeSessionFiles(claudeProjectsDir);
  const candidates: InternalClaudeCandidate[] = [];
  for (const file of files) {
    const candidate = summarizeClaudeFile(file.filePath, file.externalId, importedExternalIds);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function finalizeClaudeTurn(
  turn: ClaudeTurnDraft,
  turnIndex: number,
  externalId: string,
  partnerId: string,
  agentName: string | null = null,
): ParsedImportedMessage | undefined {
  const thinking = turn.thinkingParts.join('\n\n').trim();
  let content = turn.contentParts.join('\n\n').trim();
  if (!content) {
    if (turn.toolCalls.length > 0) {
      content = `[Executed ${turn.toolCalls.length} tool steps]`;
    } else if (thinking) {
      content = '[Thinking recorded]';
    } else {
      return undefined;
    }
  }
  const startMs = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN;
  const endMs = turn.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
  const durationMs = !Number.isNaN(startMs) && !Number.isNaN(endMs) ? Math.max(0, endMs - startMs) : undefined;
  const trajectory: MessageTrajectoryMeta = {
    ...(thinking ? { thinking } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
    ...(turn.model ? { model: turn.model } : {}),
    agentName,
    stepCount: turn.stepCount,
    toolCalls: turn.toolCalls,
  };
  return {
    senderKind: 'partner',
    senderId: partnerId,
    content,
    createdAt: turn.completedAt ?? turn.startedAt ?? new Date(0).toISOString(),
    turnId: `claude_turn_${turnIndex}`,
    meta: { trajectory, importedFrom: { source: 'claude', externalId } },
  };
}

function applyAssistantEntry(entry: RawClaudeLine, draft: ClaudeTurnDraft, stepIdx: number): void {
  draft.stepCount += 1;
  if (entry.timestamp) {
    if (!draft.startedAt) draft.startedAt = entry.timestamp;
    draft.completedAt = entry.timestamp;
  }
  if (typeof entry.message?.model === 'string' && entry.message.model.trim()) {
    draft.model = entry.message.model.trim();
  }
  const content = entry.message?.content;
  if (typeof content === 'string') {
    if (content.trim()) draft.contentParts.push(content.trim());
    return;
  }
  if (!Array.isArray(content)) return;
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
      draft.thinkingParts.push(block.thinking.trim());
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      draft.contentParts.push(block.text.trim());
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const id = block.id?.trim() || `claude_${stepIdx}_${i}`;
      const call = normalizeToolCall({ toolCallId: id, rawName: block.name, rawArgs: block.input, status: 'pending' });
      draft.toolCalls.push(call);
      draft.pendingById.set(id, call);
    }
  }
}

function readOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function attachClaudeSubagentResult(
  call: NormalizedToolCall,
  toolUseResult: unknown,
  isError: boolean,
  sessionFilePath: string,
  subagentCallsById: Map<string, NormalizedToolCall>,
): void {
  if (!toolUseResult || typeof toolUseResult !== 'object' || Array.isArray(toolUseResult)) return;
  const tur = toolUseResult as Record<string, unknown>;
  const agentId = readOptionalString(tur.agentId);
  const isSubagentTool = call.toolName === 'Agent' || call.toolName === 'Task' || Boolean(agentId);
  if (!isSubagentTool || !agentId) return;
  const subagentType = readOptionalString(call.arguments.subagent_type) ?? readOptionalString(call.arguments.subagentType);
  const description = readOptionalString(tur.description) ?? readOptionalString(call.arguments.description);
  const model = readOptionalString(tur.resolvedModel) ?? readOptionalString(call.arguments.model);
  const status = readOptionalString(tur.status);
  call.subagent = loadClaudeSubagentTrajectory(sessionFilePath, agentId, {
    subagentType,
    description,
    model,
    status,
  });
  if (status === 'async_launched' && !isError && call.subagent.status !== 'completed') {
    call.status = 'running';
  }
  subagentCallsById.set(agentId, call);
}

function applyUserToolResults(
  entry: RawClaudeLine,
  draft: ClaudeTurnDraft | undefined,
  sessionFilePath: string,
  subagentCallsById: Map<string, NormalizedToolCall>,
): boolean {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return false;
  let sawToolResult = false;
  for (const block of content) {
    if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
    sawToolResult = true;
    const call = draft?.pendingById.get(block.tool_use_id);
    if (!call) continue;
    const isError = block.is_error === true;
    call.output = truncateToolOutput(extractToolResultText(block.content));
    call.status = isError ? 'failed' : 'completed';
    draft?.pendingById.delete(block.tool_use_id);
    attachClaudeSubagentResult(call, entry.toolUseResult, isError, sessionFilePath, subagentCallsById);
  }
  return sawToolResult;
}

function applyTaskNotifications(
  notifications: readonly ParsedTaskNotification[],
  subagentCallsById: Map<string, NormalizedToolCall>,
  timestamp?: string,
): void {
  for (const notif of notifications) {
    const call = subagentCallsById.get(notif.taskId);
    if (!call) continue;
    const mappedStatus =
      notif.status === 'failed' || notif.status === 'error'
        ? 'failed'
        : notif.status === 'completed'
          ? 'completed'
          : 'running';
    call.status = mappedStatus;
    const subagent = call.subagent ?? { agentId: notif.taskId };
    subagent.status = mappedStatus;
    const fallbackOutput = notif.result || notif.summary;
    if (!subagent.finalOutput && fallbackOutput) {
      subagent.finalOutput = truncateToolOutput(fallbackOutput);
    }
    if (!subagent.completedAt && timestamp) {
      subagent.completedAt = timestamp;
    }
    call.subagent = subagent;
  }
}

function sumClaudeTotals(messages: readonly ParsedImportedMessage[]): {
  totalToolCallCount: number;
  totalThinkingChars: number;
} {
  let totalToolCallCount = 0;
  let totalThinkingChars = 0;
  for (const msg of messages) {
    totalToolCallCount += msg.meta?.trajectory?.toolCalls.length ?? 0;
    totalThinkingChars += msg.meta?.trajectory?.thinking?.length ?? 0;
  }
  return { totalToolCallCount, totalThinkingChars };
}

function processClaudeUserEntry(
  entry: RawClaudeLine,
  activeTurn: ClaudeTurnDraft | undefined,
  filePath: string,
  subagentCallsById: Map<string, NormalizedToolCall>,
  externalId: string,
  messages: ParsedImportedMessage[],
  flushTurn: () => void,
): void {
  const hasToolResults = applyUserToolResults(entry, activeTurn, filePath, subagentCallsById);
  const rawUserText = entry.isMeta ? '' : extractTextFromBlocks(entry.message?.content);
  let userText = rawUserText;
  if (rawUserText) {
    const parsed = parseTaskNotificationBlocks(rawUserText);
    if (parsed.notifications.length > 0) {
      applyTaskNotifications(parsed.notifications, subagentCallsById, entry.timestamp);
    }
    userText = parsed.remainingText;
  }
  if (userText && !hasToolResults) {
    flushTurn();
    messages.push({
      senderKind: 'user',
      senderId: 'user',
      content: userText,
      createdAt: entry.timestamp ?? new Date(0).toISOString(),
      meta: { importedFrom: { source: 'claude', externalId } },
    });
  }
}

export function parseClaudeSession(
  candidate: InternalClaudeCandidate,
  resolvedPartnerId?: string,
): ParsedSessionBundle {
  const lines = readClaudeJsonlLines(candidate.filePath);
  const messages: ParsedImportedMessage[] = [];
  const subagentCallsById = new Map<string, NormalizedToolCall>();
  let detectedAgent: string | null = candidate.summary.detectedAgent;
  let activeTurn: ClaudeTurnDraft | undefined;
  let turnIndex = 0;
  const flushTurn = (partnerId: string) => {
    if (!activeTurn) return;
    const msg = finalizeClaudeTurn(activeTurn, turnIndex, candidate.summary.externalId, partnerId, detectedAgent);
    if (msg) { messages.push(msg); turnIndex += 1; }
    activeTurn = undefined;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const entry = parseRawClaudeLine(lines[i]);
    if (!entry) continue;
    const agentSetting = extractClaudeAgentSetting(entry);
    if (agentSetting) detectedAgent = agentSetting;
    const turnPartnerId = resolvedPartnerId ?? detectedAgent ?? 'default';
    if (entry.type === 'user') {
      processClaudeUserEntry(entry, activeTurn, candidate.filePath, subagentCallsById, candidate.summary.externalId, messages, () => flushTurn(turnPartnerId));
    } else if (entry.type === 'assistant') {
      activeTurn ??= { stepCount: 0, thinkingParts: [], contentParts: [], toolCalls: [], pendingById: new Map() };
      applyAssistantEntry(entry, activeTurn, i);
    }
  }
  const effectivePartnerId = resolvedPartnerId ?? detectedAgent ?? 'default';
  flushTurn(effectivePartnerId);
  const useDefaultAgent = !detectedAgent && effectivePartnerId === 'default';
  const { alreadyImported: _a, importedConversationId: _c, ...baseCandidate } = candidate.summary;
  return {
    candidate: { ...baseCandidate, detectedAgent },
    harness: 'claude-code',
    useDefaultAgent,
    resolvedPartnerId: effectivePartnerId,
    messages,
    ...sumClaudeTotals(messages),
  };
}
