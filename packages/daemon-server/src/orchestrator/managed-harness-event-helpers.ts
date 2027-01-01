/**
 * Purpose: Turn event reduction, replay settlement, run record builders, and touched-file extraction for ManagedHarnessManager.
 * Context: Sibling helper module extracted from managed-harness-helpers.ts to satisfy <=500L/<=50L/CC<=10 AST guardrails.
 * Exports/Usage: Export applyTurnEventToRun, rebuildRunFromReplayEvents, buildFailedRunRecord, buildAbortedRunRecord, settleReplayedRun, extractTouchedFilesFromRun.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ./turn-trajectory.ts.
 */
import path from 'node:path';
import type { BrokerSessionState } from '@multiagent/agent-bridge';
import type { NormalizedToolCall, NormalizedTurnEvent, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import type { ManagedHarnessRunRecord } from '../contracts.ts';
import type { ImportSourceRoots } from '../imports/types.ts';
import { resolveLiveAgyTurnUsage } from '../usage/agy-live-usage-fallback.ts';
import { appendEventToSegments } from './turn-segments.ts';
import { mergeSubagentTrajectory } from './turn-trajectory.ts';

function pickDefinedField<K extends 'serverName' | 'output' | 'summary'>(
  key: K,
  incoming: NormalizedToolCall,
  existing: NormalizedToolCall,
): Partial<Pick<NormalizedToolCall, K>> {
  const value = incoming[key] !== undefined ? incoming[key] : existing[key];
  return value !== undefined ? ({ [key]: value } as Partial<Pick<NormalizedToolCall, K>>) : {};
}

function mergeNormalizedToolCall(existing: NormalizedToolCall | undefined, incoming: NormalizedToolCall): NormalizedToolCall {
  if (!existing) {
    const subagent = mergeSubagentTrajectory(undefined, incoming.subagent);
    return { ...incoming, arguments: { ...incoming.arguments }, ...(subagent ? { subagent } : {}) };
  }
  const subagent = mergeSubagentTrajectory(existing.subagent, incoming.subagent);
  const args = Object.keys(incoming.arguments).length > 0 ? { ...existing.arguments, ...incoming.arguments } : existing.arguments;
  return {
    toolCallId: incoming.toolCallId,
    canonicalName: incoming.canonicalName || existing.canonicalName,
    kind: incoming.kind ?? existing.kind,
    ...pickDefinedField('serverName', incoming, existing),
    toolName: incoming.toolName || existing.toolName,
    arguments: args,
    status: incoming.status,
    ...pickDefinedField('summary', incoming, existing),
    ...pickDefinedField('output', incoming, existing),
    ...(subagent ? { subagent } : {}),
  };
}

function upsertToolCall(list: readonly NormalizedToolCall[], incoming: NormalizedToolCall): NormalizedToolCall[] {
  const idx = list.findIndex((t) => t.toolCallId === incoming.toolCallId);
  if (idx === -1) return [...list, mergeNormalizedToolCall(undefined, incoming)];
  const next = [...list];
  next[idx] = mergeNormalizedToolCall(list[idx], incoming);
  return next;
}

import { completedReply } from './completed-reply.ts';

function computeUsageContextTokens(u?: TurnUsageMetrics): number {
  if (!u) return 0;
  if (typeof u.totalContextTokens === 'number') return u.totalContextTokens;
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0);
}

function computeDurationMs(startedAt: string, endedAt: string): number {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

export interface ApplyTurnEventOptions {
  readonly stateDir?: string;
  readonly trajectoryRoots?: ImportSourceRoots;
}

function applyTurnCompleted(
  record: ManagedHarnessRunRecord,
  event: Extract<NormalizedTurnEvent, { kind: 'turn_completed' }>,
  nowIso: string,
  options?: ApplyTurnEventOptions,
): ManagedHarnessRunRecord {
  if (record.status === 'aborted') return record;
  const resolvedUsage = resolveLiveAgyTurnUsage({
    harness: record.harness,
    externalSessionId: record.externalSessionId,
    geminiDir: record.geminiDir,
    agyAccountId: record.agyAccountId,
    stateDir: options?.stateDir,
    trajectoryRoots: options?.trajectoryRoots,
    explicitUsage: event.usage,
    priorContextTokens: record.contextTokens,
  });
  const contextTokens = Math.max(record.contextTokens, computeUsageContextTokens(resolvedUsage));
  const finalOutput = completedReply(event, record.textBuffer, record.harness) || null;
  return {
    ...record,
    status: 'completed',
    contextTokens,
    finalOutput,
    completedAt: nowIso,
    updatedAt: nowIso,
    durationMs: computeDurationMs(record.startedAt, nowIso),
  };
}

function applyTurnError(
  record: ManagedHarnessRunRecord,
  event: Extract<NormalizedTurnEvent, { kind: 'turn_error' }>,
  nowIso: string,
): ManagedHarnessRunRecord {
  if (record.status === 'aborted') return record;
  return buildFailedRunRecord(record, event.message, nowIso);
}

export function applyTurnEventToRun(
  record: ManagedHarnessRunRecord,
  event: NormalizedTurnEvent,
  nowIso: string = new Date().toISOString(),
  options?: ApplyTurnEventOptions,
): ManagedHarnessRunRecord {
  const segEvent = event.timestamp ? event : ({ ...event, timestamp: nowIso } as NormalizedTurnEvent);
  switch (event.kind) {
    case 'turn_started':
      return { ...record, updatedAt: nowIso };
    case 'thinking_delta': {
      const nextThinking = record.thinkingBuffer.length > 0 || event.delta.trim().length > 0
        ? `${record.thinkingBuffer}${event.delta}`
        : record.thinkingBuffer;
      return {
        ...record,
        thinkingBuffer: nextThinking,
        segments: appendEventToSegments(record.segments ?? [], segEvent),
        updatedAt: nowIso,
      };
    }
    case 'text_delta':
      return {
        ...record,
        textBuffer: `${record.textBuffer}${event.delta}`,
        segments: appendEventToSegments(record.segments ?? [], segEvent),
        updatedAt: nowIso,
      };
    case 'tool_call':
    case 'tool_call_update':
      return {
        ...record,
        toolCalls: upsertToolCall(record.toolCalls, event.call),
        segments: appendEventToSegments(record.segments ?? [], segEvent),
        updatedAt: nowIso,
      };
    case 'turn_completed':
      return applyTurnCompleted(record, event, nowIso, options);
    case 'turn_error':
      return applyTurnError(record, event, nowIso);
    default:
      return record;
  }
}

export function rebuildRunFromReplayEvents(
  baseRecord: ManagedHarnessRunRecord,
  events: readonly NormalizedTurnEvent[],
): ManagedHarnessRunRecord {
  if (events.length === 0) return baseRecord;
  let next: ManagedHarnessRunRecord = {
    ...baseRecord,
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    segments: [],
    finalOutput: null,
    errorMessage: null,
  };
  for (const ev of events) {
    next = applyTurnEventToRun(next, ev, ev.timestamp || new Date().toISOString());
  }
  return next;
}

const FILE_MUTATING_TOOL_NAMES = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'notebookedit', 'notebook_edit',
  'patch', 'apply_patch', 'applypatch', 'write_file', 'write_to_file',
  'edit_file', 'replace_file_content', 'multi_replace_file_content',
  'create_file', 'delete_file', 'remove_file',
]);

const SINGLE_PATH_KEYS = [
  'file_path', 'filePath', 'path', 'target_file', 'targetFile', 'TargetFile',
  'notebook_path', 'notebookPath', 'filename', 'file', 'destination', 'dest_path', 'destPath',
] as const;

const ARRAY_PATH_KEYS = ['paths', 'files', 'targets', 'edits', 'file_paths', 'filePaths'] as const;

function normalizeTouchedPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.') return null;
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (!normalized || normalized === '.' || normalized === '..') return null;
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function isFileMutatingToolCall(tc: NormalizedToolCall): boolean {
  for (const rawName of [tc.toolName, tc.canonicalName]) {
    const clean = (rawName || '').trim().toLowerCase();
    if (!clean) continue;
    const slashSeg = clean.slice(clean.lastIndexOf('/') + 1);
    if (FILE_MUTATING_TOOL_NAMES.has(slashSeg)) return true;
    const mcpSeg = slashSeg.includes('__') ? slashSeg.slice(slashSeg.lastIndexOf('__') + 2) : slashSeg;
    if (FILE_MUTATING_TOOL_NAMES.has(mcpSeg)) return true;
  }
  return false;
}

function addNormalizedPath(seen: Set<string>, raw: unknown): void {
  const norm = normalizeTouchedPath(raw);
  if (norm) seen.add(norm);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectPathsFromArrayItem(seen: Set<string>, item: unknown): void {
  if (typeof item === 'string') {
    addNormalizedPath(seen, item);
    return;
  }
  if (!isPlainRecord(item)) return;
  for (const key of SINGLE_PATH_KEYS) addNormalizedPath(seen, item[key]);
}

function collectPathsFromPatchText(seen: Set<string>, patch: unknown): void {
  if (typeof patch !== 'string') return;
  for (const match of patch.matchAll(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
    addNormalizedPath(seen, match[1]);
  }
}

function collectPathsFromPayload(seen: Set<string>, payload: unknown): void {
  if (!isPlainRecord(payload)) return;
  for (const key of SINGLE_PATH_KEYS) addNormalizedPath(seen, payload[key]);
  for (const key of ARRAY_PATH_KEYS) {
    const arr = payload[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) collectPathsFromArrayItem(seen, item);
  }
  collectPathsFromPatchText(seen, payload.patch);
}

export function extractTouchedFilesFromRun(run: Pick<ManagedHarnessRunRecord, 'toolCalls'>): string[] {
  const seen = new Set<string>();
  for (const tc of run.toolCalls) {
    if (!isFileMutatingToolCall(tc)) continue;
    collectPathsFromPayload(seen, tc.arguments);
    collectPathsFromPayload(seen, (tc as { input?: unknown }).input);
  }
  return [...seen];
}

export function buildFailedRunRecord(
  run: ManagedHarnessRunRecord,
  reason: string,
  nowIso: string = new Date().toISOString(),
): ManagedHarnessRunRecord {
  return {
    ...run,
    status: 'failed',
    errorMessage: reason,
    completedAt: nowIso,
    updatedAt: nowIso,
    durationMs: computeDurationMs(run.startedAt, nowIso),
  };
}

export function buildAbortedRunRecord(
  run: ManagedHarnessRunRecord,
  nowIso: string = new Date().toISOString(),
): ManagedHarnessRunRecord {
  return {
    ...run,
    status: 'aborted',
    completedAt: nowIso,
    updatedAt: nowIso,
    durationMs: computeDurationMs(run.startedAt, nowIso),
  };
}

function replayOutput(record: ManagedHarnessRunRecord) {
  return record.finalOutput ?? (record.textBuffer.length > 0 ? record.textBuffer : null);
}

export function settleReplayedRun(
  record: ManagedHarnessRunRecord,
  brokerState: BrokerSessionState,
  events: readonly NormalizedTurnEvent[],
  nowIso: string = new Date().toISOString(),
): ManagedHarnessRunRecord {
  if (record.status !== 'running' || brokerState !== 'idle') return record;
  const hasErrorEvent = events.some((ev) => ev.kind === 'turn_error' || (ev as { kind: string }).kind === 'turn_failed');
  if (hasErrorEvent || record.errorMessage) {
    return buildFailedRunRecord(record, record.errorMessage || 'Child harness turn failed before daemon restart', nowIso);
  }
  const finalOutput = replayOutput(record);
  return {
    ...record,
    status: 'completed',
    finalOutput,
    completedAt: record.completedAt ?? nowIso,
    updatedAt: nowIso,
    durationMs: record.durationMs ?? computeDurationMs(record.startedAt, nowIso),
  };
}
