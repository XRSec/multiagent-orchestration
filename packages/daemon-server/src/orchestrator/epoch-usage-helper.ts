/**
 * Purpose: Real context-token resolution (usage + bounded AGY transcript fallback) and externalSessionId epoch sync.
 * Context: Prevents 16x session_epochs undercount and closes stale epochs automatically when externalSessionId changes.
 * Exports/Usage: Export readLatestAgyContextTokens and resolveTurnEpochUsageAndSync from './epoch-usage-helper.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../blackboard/*, ../db/sqlite-store.ts.
 */
import fs from 'node:fs';
import { normalizeThreadId } from '../blackboard/thread-scope-helpers.ts';
import path from 'node:path';
import type { HarnessId, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import type { EpochStore, SessionEpochRecord } from '../blackboard/epoch-store.ts';
import type { EpochHandoffPacket } from '../blackboard/handoff-packet.ts';
import { estimateTokenCount, type GroupBlackboardStore } from '../blackboard/index.ts';
import { computeContextTokensFromUsage } from '../blackboard/perception-distiller.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { getTurnExternalSessionId, getTurnPromptTokens, getTurnUsage } from './scope-turn-handler.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;

export interface ReadLatestAgyContextTokensInput {
  readonly stateDir?: string;
  readonly agyAccountId?: string | null;
  readonly externalSessionId?: string | null;
  readonly agyRoots?: readonly string[];
}

export interface ResolveTurnEpochUsageInput {
  readonly threadId?: string | null;
  readonly epochStore: EpochStore;
  readonly blackboard: GroupBlackboardStore;
  readonly store: DaemonSqliteStore;
  readonly stateDir?: string;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly harness?: HarnessId;
  readonly settled: ActiveTurnTracker | null;
  readonly replyText: string;
  readonly explicitUsage?: TurnUsageMetrics;
  readonly expectedEpochId?: string;
  readonly getLatestEntrySeq: () => number;
  readonly buildHandoffPacket: (epochNo: number) => EpochHandoffPacket;
}

const turnExpectedEpochByTracker = new WeakMap<ActiveTurnTracker, string>();

export function setTurnExpectedEpochId(tracker: ActiveTurnTracker, epochId: string | undefined): void {
  if (epochId) turnExpectedEpochByTracker.set(tracker, epochId);
}

export function getTurnExpectedEpochId(settled: ActiveTurnTracker | null | undefined): string | undefined {
  return settled ? turnExpectedEpochByTracker.get(settled) : undefined;
}

export interface ResolveTurnEpochUsageResult {
  readonly contextWindow?: number;
  readonly activeEpoch: SessionEpochRecord;
  readonly contextTokens: number;
  readonly deltaEstimate: number;
  readonly rotatedOnExternalSessionChange: boolean;
}

function isSafeSegment(value?: string | null): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !trimmed.includes('..') && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0');
}

function isInsideRoot(realRoot: string, targetPath: string): boolean {
  try {
    const realTarget = fs.realpathSync(targetPath);
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

function addCandidateRoot(out: string[], seen: Set<string>, candidate: string): void {
  const resolved = path.resolve(candidate);
  if (seen.has(resolved)) return;
  try {
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch {
    return;
  }
  seen.add(resolved);
  out.push(resolved);
}

function hasAgyRoots(roots?: readonly string[]): roots is readonly string[] {
  return Boolean(roots?.length);
}

function listCandidateAgyRoots(input: ReadLatestAgyContextTokensInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (hasAgyRoots(input.agyRoots)) {
    for (const root of input.agyRoots) addCandidateRoot(out, seen, root);
    return out;
  }
  const stateDir = input.stateDir?.trim();
  if (!stateDir) return out;
  if (isSafeSegment(input.agyAccountId)) {
    addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'accounts', input.agyAccountId.trim(), '.gemini', 'antigravity-cli'));
  }
  const accountsDir = path.join(stateDir, 'engines', 'antigravity', 'accounts');
  try {
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isSafeSegment(entry.name)) {
        addCandidateRoot(out, seen, path.join(accountsDir, entry.name, '.gemini', 'antigravity-cli'));
      }
    }
  } catch { /* Ignore unreadable accounts dir. */ }
  addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'api-home', '.gemini', 'antigravity-cli'));
  addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'home', '.gemini', 'antigravity-cli'));
  return out;
}

function readTailSlice(fd: number, size: number): string {
  const readLen = Math.min(size, MAX_TRANSCRIPT_TAIL_BYTES);
  const startOffset = Math.max(0, size - readLen);
  const buf = Buffer.allocUnsafe(readLen);
  let offset = 0;
  while (offset < readLen) {
    const n = fs.readSync(fd, buf, offset, readLen - offset, startOffset + offset);
    if (n <= 0) break;
    offset += n;
  }
  const text = buf.subarray(0, offset).toString('utf8');
  if (startOffset === 0) return text;
  const nl = text.indexOf('\n');
  return nl >= 0 ? text.slice(nl + 1) : '';
}

function readBoundedTail(filePath: string, realRoot: string): string | undefined {
  if (!isInsideRoot(realRoot, filePath)) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size > 0 ? readTailSlice(fd, stat.size) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Ignore close error. */ }
    }
  }
}

function readNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function buildPlannerUsage(
  inputTokens: number | undefined,
  cacheReadInputTokens: number | undefined,
  outputTokens: number | undefined,
): TurnUsageMetrics {
  const out: TurnUsageMetrics = { totalContextTokens: (inputTokens ?? 0) + (cacheReadInputTokens ?? 0) };
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (cacheReadInputTokens !== undefined) out.cacheReadInputTokens = cacheReadInputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  return out;
}

function parsePlannerStepUsage(line: string): TurnUsageMetrics | undefined {
  let step: Record<string, unknown>;
  try { step = JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  if (step.type !== 'PLANNER_RESPONSE') return undefined;
  const inputTokens = readNonNegInt(step.input_tokens);
  const cacheReadInputTokens = readNonNegInt(step.cache_read_tokens) ?? readNonNegInt(step.cache_read_input_tokens);
  if (inputTokens === undefined && cacheReadInputTokens === undefined) return undefined;
  return buildPlannerUsage(inputTokens, cacheReadInputTokens, readNonNegInt(step.output_tokens));
}

function parseLatestPlannerUsage(tailText: string): TurnUsageMetrics | undefined {
  const lines = tailText.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    const usage = parsePlannerStepUsage(trimmed);
    if (usage) return usage;
  }
  return undefined;
}

export function readLatestAgyContextTokens(input: ReadLatestAgyContextTokensInput): TurnUsageMetrics | undefined {
  if (!isSafeSegment(input.externalSessionId)) return undefined;
  const sessionId = input.externalSessionId.trim();
  for (const rootDir of listCandidateAgyRoots(input)) {
    let realRoot: string;
    try { realRoot = fs.realpathSync(rootDir); } catch { continue; }
    const logsDir = path.join(rootDir, 'brain', sessionId, '.system_generated', 'logs');
    for (const fileName of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const tail = readBoundedTail(path.join(logsDir, fileName), realRoot);
      const parsed = tail ? parseLatestPlannerUsage(tail) : undefined;
      if (parsed) return parsed;
    }
  }
  return undefined;
}

function rotateIfExternalSessionDrifted(
  input: ResolveTurnEpochUsageInput,
  current: SessionEpochRecord,
  externalSessionId: string | undefined,
): { epoch: SessionEpochRecord; rotated: boolean } {
  if (!current.externalSessionId || !externalSessionId || current.externalSessionId === externalSessionId) {
    return { epoch: current, rotated: false };
  }
  const packet = input.buildHandoffPacket(current.epochNo + 1);
  const next = input.epochStore.rotateEpoch({
    conversationId: input.conversationId, threadId: input.threadId,
    partnerId: input.partnerId,
    endEntrySeq: input.getLatestEntrySeq(),
    handoffPacketJson: JSON.stringify(packet),
    nextExternalSessionId: externalSessionId,
    nextHarness: input.harness ?? current.harness,
  });
  const currentGroupEpoch = input.blackboard.getGroupLeaseEpoch(input.conversationId, input.threadId);
  input.blackboard.upsertCursor({
    conversationId: input.conversationId, threadId: input.threadId,
    partnerId: input.partnerId,
    leaseEpoch: currentGroupEpoch,
    estimatedTokens: 0,
  });
  return { epoch: next, rotated: true };
}

function resolveEffectiveUsage(
  input: ResolveTurnEpochUsageInput,
  activeHarness: string | null,
  agyAccountId: string | null | undefined,
  externalSessionId: string | undefined,
): TurnUsageMetrics | undefined {
  const direct = input.explicitUsage ?? getTurnUsage(input.settled);
  if (direct) return direct;
  if ((input.harness ?? activeHarness) !== 'agy') return undefined;
  return readLatestAgyContextTokens({ stateDir: input.stateDir, agyAccountId, externalSessionId });
}

function resolveUsageEstimate(input: ResolveTurnEpochUsageInput, activeEpoch: SessionEpochRecord, rotated: boolean,
  usageTokens: number | undefined, estimatedTokens?: number) {
  const baseline = rotated ? 0 : activeEpoch.contextTokens;
  const prevTokens = rotated ? 0 : Math.max(estimatedTokens ?? 0, activeEpoch.contextTokens);
  const deltaEstimate = (getTurnPromptTokens(input.settled) ?? 0) + estimateTokenCount(input.replyText);
  const contextTokens = usageTokens !== undefined ? Math.max(baseline, usageTokens) : prevTokens + Math.max(1, deltaEstimate);

  return { contextTokens, deltaEstimate };
}

function isStaleClosedExternalSessionId(
  input: ResolveTurnEpochUsageInput,
  initial: SessionEpochRecord,
  candidateExtId: string | undefined,
): boolean {
  if (!candidateExtId || initial.externalSessionId || initial.epochNo <= 0 || initial.contextTokens > 0) return false;
  return input.epochStore
    .listEpochs(input.conversationId, input.partnerId, input.threadId)
    .some((e) => e.status === 'closed' && e.externalSessionId === candidateExtId);
}

function buildStaleEpochSettlementResult(
  input: ResolveTurnEpochUsageInput,
  initial: SessionEpochRecord,
  expectedEpochId: string,
): ResolveTurnEpochUsageResult {
  const prior = input.epochStore
    .listEpochs(input.conversationId, input.partnerId, input.threadId)
    .find((e) => e.id === expectedEpochId);
  const deltaEstimate = (getTurnPromptTokens(input.settled) ?? 0) + estimateTokenCount(input.replyText);
  return {
    activeEpoch: prior ? { ...prior, contextTokens: 0 } : { ...initial, id: expectedEpochId, contextTokens: 0 },
    contextTokens: initial.contextTokens,
    deltaEstimate,
    rotatedOnExternalSessionChange: false,
  };
}

export function resolveTurnEpochUsageAndSync(input: ResolveTurnEpochUsageInput): ResolveTurnEpochUsageResult {
  const initial = input.epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.harness, input.threadId);
  const expectedEpochId = input.expectedEpochId ?? getTurnExpectedEpochId(input.settled);
  if (expectedEpochId && initial.id !== expectedEpochId) {
    return buildStaleEpochSettlementResult(input, initial, expectedEpochId);
  }
  const scopeRecord = input.store.getPartnerScopeSession(input.conversationId, normalizeThreadId(input.threadId), input.partnerId);
  const candidateExternalId = getTurnExternalSessionId(input.settled) ?? scopeRecord?.externalSessionId ?? undefined;
  const externalSessionId = isStaleClosedExternalSessionId(input, initial, candidateExternalId) ? undefined : candidateExternalId;
  const { epoch: activeEpoch, rotated } = rotateIfExternalSessionDrifted(input, initial, externalSessionId);

  const usage = resolveEffectiveUsage(input, activeEpoch.harness, scopeRecord?.agyAccountId, externalSessionId);
  const usageTokens = computeContextTokensFromUsage(usage);
  const cursor = input.blackboard.getCursor(input.conversationId, input.partnerId, input.threadId);
  const { contextTokens, deltaEstimate } = resolveUsageEstimate(input, activeEpoch, rotated, usageTokens, cursor?.estimatedTokens);
  const updated =
    input.epochStore.updateEpochTokens(activeEpoch.id, contextTokens, externalSessionId, { reset: rotated }, input.harness) ??
    activeEpoch;
  return { activeEpoch: updated, contextTokens, deltaEstimate, rotatedOnExternalSessionChange: rotated, contextWindow: usage?.contextWindow };
}
