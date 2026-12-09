/**
 * Purpose: Pure, DOM-free HTTP client and snapshot merger for live Claude Code CLI subagent JSONL session inspection.
 * Context: Calls POST /api/subagents/claude-session and hydrates empty or sparse in-memory subagent trajectories for Col 3 & Col 4+.
 * Exports/Usage: Export ClaudeCliSubagentSessionRequest, ClaudeCliSubagentSessionSnapshot, fetchClaudeCliSubagentSession, isClaudeCliSubagentCandidate, mergeClaudeLiveSnapshot, and cache helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentPaneEntry,
  SubagentTrajectory,
} from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export interface ClaudeCliSubagentSessionRequest {
  cwd?: string;
  sessionId?: string;
  command?: string;
  agentType?: string;
  promptSnippet?: string;
  startedAt?: string;
}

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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_CMD_PATTERN = /\bclaude\b/i;
const STATUS_ONLY_OUTPUT_PATTERN = /^(?:completed|running|pending|done|ok|success|started|finished)\.?$/i;

const hydratedNestedCache = new Map<string, { call: NormalizedToolCall; subagent: SubagentTrajectory | null }>();

export function extractCommandFromToolCall(call?: NormalizedToolCall | null): string | undefined {
  const args = call?.arguments;
  if (!args) return undefined;
  for (const key of ['CommandLine', 'command', 'cmd'] as const) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function isClaudeCliSubagentCandidate(
  call?: NormalizedToolCall | null,
  subagent?: SubagentTrajectory | null,
): boolean {
  if (subagent?.harness === 'claude-code') return true;
  const command = extractCommandFromToolCall(call);
  if (command && CLAUDE_CMD_PATTERN.test(command)) return true;
  const agentId = subagent?.agentId?.trim() ?? '';
  const hasEmptyTools = !subagent?.toolCalls || subagent.toolCalls.length === 0;
  return UUID_PATTERN.test(agentId) && hasEmptyTools;
}

function pickRicherThinking(baseThinking?: string, snapThinking?: string): string | undefined {
  const snapTrimmed = snapThinking?.trim() ?? '';
  const baseTrimmed = baseThinking?.trim() ?? '';
  if (!snapTrimmed) return baseThinking;
  if (!baseTrimmed || snapThinking!.length >= baseThinking!.length) return snapThinking;
  return baseThinking;
}

function pickRicherFinalOutput(baseOutput?: string, snapOutput?: string): string | undefined {
  const snapTrimmed = snapOutput?.trim() ?? '';
  const baseTrimmed = baseOutput?.trim() ?? '';
  if (!snapTrimmed) return baseOutput;
  if (!baseTrimmed || STATUS_ONLY_OUTPUT_PATTERN.test(baseTrimmed) || snapTrimmed.length >= baseTrimmed.length) {
    return snapOutput;
  }
  return baseOutput;
}

function resolveMergedStatus(
  baseStatus: SubagentTrajectory['status'] | undefined,
  snapshot: ClaudeCliSubagentSessionSnapshot,
): SubagentTrajectory['status'] {
  if (snapshot.isLikelyRunning) return 'running';
  if (snapshot.status === 'completed' || snapshot.status === 'failed') return snapshot.status;
  return baseStatus ?? snapshot.status;
}

export function mergeClaudeLiveSnapshot(
  base: SubagentTrajectory | null | undefined,
  snapshot: ClaudeCliSubagentSessionSnapshot | null | undefined,
): SubagentTrajectory | null {
  if (!snapshot || !snapshot.available) return base ?? null;
  const baseCount = base?.toolCalls?.length ?? 0;
  const snapCount = snapshot.toolCalls.length;
  const toolCalls = snapCount > baseCount || baseCount === 0 ? snapshot.toolCalls : base?.toolCalls;
  const thinking = pickRicherThinking(base?.thinking, snapshot.thinking);
  const finalOutput = pickRicherFinalOutput(base?.finalOutput, snapshot.finalOutput);
  const model = snapshot.model || base?.model;
  const durationMs = snapshot.durationMs ?? base?.durationMs;
  const agentId = snapshot.sessionId ?? base?.agentId;
  const subagentType = base?.subagentType || snapshot.agentType;
  const description = base?.description || snapshot.prompt;
  const prompt = base?.prompt || snapshot.prompt;

  return {
    ...(base ?? {}),
    ...(agentId ? { agentId } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(finalOutput !== undefined ? { finalOutput } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    harness: base?.harness ?? 'claude-code',
    status: resolveMergedStatus(base?.status, snapshot),
  };
}

function buildNestedCacheKey(conversationId: string, pathIds: readonly string[]): string {
  return `${conversationId}::${pathIds.join('>')}`;
}

function indexNestedToolCalls(
  conversationId: string,
  prefixPath: readonly string[],
  toolCalls: readonly SubagentChildToolCall[],
): void {
  for (const child of toolCalls) {
    const nextPath = [...prefixPath, child.toolCallId];
    const normalized: NormalizedToolCall = {
      toolCallId: child.toolCallId,
      canonicalName: child.canonicalName,
      kind: child.kind,
      ...(child.serverName ? { serverName: child.serverName } : {}),
      toolName: child.toolName,
      arguments: child.arguments,
      status: child.status,
      ...(child.output !== undefined ? { output: child.output } : {}),
      ...(child.subagent ? { subagent: child.subagent } : {}),
    };
    hydratedNestedCache.set(buildNestedCacheKey(conversationId, nextPath), {
      call: normalized,
      subagent: child.subagent ?? null,
    });
    if (child.subagent?.toolCalls?.length) {
      indexNestedToolCalls(conversationId, nextPath, child.subagent.toolCalls);
    }
  }
}

export function cacheHydratedSubagentLineage(entry: SubagentPaneEntry, subagent: SubagentTrajectory | null): void {
  if (!subagent?.toolCalls?.length) return;
  indexNestedToolCalls(entry.conversationId, entry.pathToolCallIds, subagent.toolCalls);
}

export function resolveHydratedNestedSubagent(
  entry: SubagentPaneEntry,
): { call: NormalizedToolCall; subagent: SubagentTrajectory | null } | null {
  return hydratedNestedCache.get(buildNestedCacheKey(entry.conversationId, entry.pathToolCallIds)) ?? null;
}

export async function fetchClaudeCliSubagentSession(
  baseUrl: string,
  request: ClaudeCliSubagentSessionRequest,
  signal?: AbortSignal,
): Promise<ClaudeCliSubagentSessionSnapshot> {
  const url = `${normalizeBaseUrl(baseUrl)}/api/subagents/claude-session`;
  const init: RequestInit = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    ...(signal ? { signal } : {}),
  };
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Malformed JSON from /api/subagents/claude-session');
    }
  }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as { ok: boolean; data?: ClaudeCliSubagentSessionSnapshot; error?: { code?: string; message?: string } };
    if (env.ok && env.data) return env.data;
    throw new DaemonApiError(
      response.status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${response.status})`,
    );
  }
  throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on /api/subagents/claude-session`);
}
