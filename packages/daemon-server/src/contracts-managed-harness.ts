/**
 * Purpose: Frozen Track T7 wire contracts, Zod schemas, and facade types for Broker-managed child harnesses.
 * Context: Re-exported by ./contracts.ts for ManagedHarnessStore, ManagedHarnessManager, HTTP routes, and Web UI.
 * Exports/Usage: Import schemas and types via '@multiagent/daemon-server/contracts' or './contracts-managed-harness.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema,
  HarnessIdSchema,
  ImageAttachmentSchema,
  NormalizedToolCallSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type HarnessId,
  type HarnessLaunchCommand,
  type ImageAttachment,
  type NormalizedToolCall,
  type SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';
import { TaskCallbackRequestSchema, type TaskCallbackRequest } from './contracts-callbacks.ts';
import type { TurnTrajectorySegment } from './orchestrator/turn-segments.ts';

export const NormalizedPermissionModeSchema = SessionPermissionModeSchema.optional();
export const RequiredNormalizedPermissionModeSchema = SessionPermissionModeSchema;


export const HarnessLaunchCommandSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  displayCommand: z.string(),
  cwd: z.string(),
  pid: z.number().int().optional(),
  envKeys: z.array(z.string()).optional(),
  capturedAt: z.string(),
});

export const MANAGED_HARNESS_MODEL_SOURCES = [
  'explicit',
  'partner-passive',
  'workbench-default',
  'provider-slot',
  'harness-default',
] as const;
export type ManagedHarnessModelSource = (typeof MANAGED_HARNESS_MODEL_SOURCES)[number];
export const ManagedHarnessModelSourceSchema = z.enum(MANAGED_HARNESS_MODEL_SOURCES);

export const MANAGED_HARNESS_MODEL_RESOLUTION_KINDS = ['direct', 'routed'] as const;
export type ManagedHarnessModelResolutionKind = (typeof MANAGED_HARNESS_MODEL_RESOLUTION_KINDS)[number];
export const ManagedHarnessModelResolutionKindSchema = z.enum(MANAGED_HARNESS_MODEL_RESOLUTION_KINDS);

export const MANAGED_HARNESS_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'aborted',
] as const;
export type ManagedHarnessRunStatus = (typeof MANAGED_HARNESS_RUN_STATUSES)[number];
export const ManagedHarnessRunStatusSchema = z.enum(MANAGED_HARNESS_RUN_STATUSES);

export const MANAGED_HARNESS_WAKE_POLICIES = ['each', 'on_error_or_wave_idle', 'never'] as const;
export type ManagedHarnessWakePolicy = (typeof MANAGED_HARNESS_WAKE_POLICIES)[number];
export const ManagedHarnessWakePolicySchema = z.enum(MANAGED_HARNESS_WAKE_POLICIES);

export const MANAGED_HARNESS_CONTINUATION_TIERS = [
  'steered',
  'in_place_reuse',
  'in_place_hot_switch',
  'cold_continue',
] as const;
export type ManagedHarnessContinuationTier = (typeof MANAGED_HARNESS_CONTINUATION_TIERS)[number];

const TurnTrajectorySegmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('thinking'), text: z.string(), startedAt: z.string(), updatedAt: z.string() }),
  z.object({ kind: z.literal('tools'), callIds: z.array(z.string()), startedAt: z.string(), updatedAt: z.string() }),
  z.object({ kind: z.literal('text'), text: z.string(), startedAt: z.string(), updatedAt: z.string() }),
]);

export const ManagedHarnessRunRecordSchema = z.object({
  runId: z.string().min(1),
  parentConversationId: z.string().min(1),
  parentThreadId: z.string().nullable(),
  parentPartnerId: z.string().min(1),
  daemonSessionId: z.string().min(1),
  externalSessionId: z.string().nullable(),
  harness: HarnessIdSchema,
  role: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string().min(1),
  requestedModel: z.string().nullable().optional(),
  resolvedModel: z.string().min(1),
  modelSource: ManagedHarnessModelSourceSchema,
  effortLevel: EffortLevelSchema,
  permissionMode: RequiredNormalizedPermissionModeSchema,
  status: ManagedHarnessRunStatusSchema,
  brokerManaged: z.literal(true),
  prompt: z.string(),
  thinkingBuffer: z.string(),
  textBuffer: z.string(),
  toolCalls: z.array(NormalizedToolCallSchema),
  segments: z.array(TurnTrajectorySegmentSchema).optional(),
  finalOutput: z.string().nullable(),
  errorMessage: z.string().nullable(),
  contextTokens: z.number().int().nonnegative(),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  launchCommand: HarnessLaunchCommandSchema.nullable().optional(),
  notifyOnComplete: z.boolean().optional(),
  completionNotifiedAt: z.string().nullable().optional(),
  affairKey: z.string().nullable().optional(),
  providerId: z.string().nullable().optional(),
  agyAccountId: z.string().nullable().optional(),
  geminiDir: z.string().nullable().optional(),
  modelResolutionKind: ManagedHarnessModelResolutionKindSchema.optional(),
  routeId: z.string().nullable().optional(),
  routeSourceKey: z.string().nullable().optional(),
  waveId: z.string().nullable().optional(),
  wakePolicy: ManagedHarnessWakePolicySchema.optional(),
  warmIdle: z.boolean().optional(),
  detailsOmitted: z.boolean().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  latestToolName: z.string().nullable().optional(),
  latestToolSummary: z.string().nullable().optional(),
});

export interface ManagedHarnessRunRecord {
  readonly runId: string;
  readonly parentConversationId: string;
  readonly parentThreadId: string | null;
  readonly parentPartnerId: string;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly harness: HarnessId;
  readonly role: string;
  readonly title: string;
  readonly cwd: string;
  readonly requestedModel?: string | null;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly effortLevel: EffortLevel;
  readonly permissionMode: SessionPermissionMode;
  readonly status: ManagedHarnessRunStatus;
  readonly brokerManaged: true;
  readonly prompt: string;
  readonly thinkingBuffer: string;
  readonly textBuffer: string;
  readonly toolCalls: NormalizedToolCall[];
  readonly segments?: readonly TurnTrajectorySegment[];
  readonly finalOutput: string | null;
  readonly errorMessage: string | null;
  readonly contextTokens: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  readonly launchCommand?: HarnessLaunchCommand | null;
  readonly notifyOnComplete?: boolean;
  readonly completionNotifiedAt?: string | null;
  readonly affairKey?: string | null;
  readonly providerId?: string | null;
  readonly agyAccountId?: string | null;
  readonly geminiDir?: string | null;
  readonly modelResolutionKind?: ManagedHarnessModelResolutionKind;
  readonly routeId?: string | null;
  readonly routeSourceKey?: string | null;
  readonly waveId?: string | null;
  readonly wakePolicy?: ManagedHarnessWakePolicy;
  readonly warmIdle?: boolean;
  readonly detailsOmitted?: boolean;
  readonly toolCallCount?: number;
  readonly latestToolName?: string | null;
  readonly latestToolSummary?: string | null;
}

export interface ListManagedHarnessesOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly status?: ManagedHarnessRunStatus;
  readonly includeDetails?: boolean;
}

export const SpawnManagedHarnessBodySchema = z.object({
  parentConversationId: z.string().trim().min(1).optional(),
  parentThreadId: z.string().trim().min(1).nullable().optional(),
  parentPartnerId: z.string().trim().min(1).optional(),
  harness: HarnessIdSchema.optional(),
  role: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
  cwd: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).nullable().optional(),
  providerId: z.string().trim().min(1).nullable().optional(),
  routeId: z.string().trim().min(1).nullable().optional(),
  accountId: z.string().trim().min(1).nullable().optional(),
  effort: EffortLevelSchema.optional(),
  permissionMode: NormalizedPermissionModeSchema,
  systemPrompt: z.string().optional(),
  agentName: z.string().trim().min(1).optional(),
  wait: z.boolean().optional(),
  timeoutMs: z.number().finite().positive().optional(),
  notifyOnComplete: z.boolean().optional(),
  waveId: z.string().trim().min(1).nullable().optional(),
  wakePolicy: ManagedHarnessWakePolicySchema.optional(),
  affairKey: z.string().trim().min(1).nullable().optional(),
  callback: TaskCallbackRequestSchema.optional(),
});

export interface SpawnManagedHarnessInput {
  readonly parentConversationId: string;
  readonly parentThreadId?: string | null;
  readonly parentPartnerId?: string;
  readonly harness?: HarnessId;
  readonly role?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly cwd?: string;
  readonly model?: string | null;
  readonly providerId?: string | null;
  readonly routeId?: string | null;
  readonly accountId?: string | null;
  readonly effort?: EffortLevel;
  readonly permissionMode?: SessionPermissionMode;
  readonly systemPrompt?: string;
  readonly agentName?: string;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
  readonly notifyOnComplete?: boolean;
  readonly waveId?: string | null;
  readonly wakePolicy?: ManagedHarnessWakePolicy;
  readonly affairKey?: string | null;
  readonly dispatchJobId?: string;
  readonly resumeExternalSessionId?: string | null;
  readonly callback?: TaskCallbackRequest;
}

export interface ContinueManagedHarnessOptions {
  readonly model?: string | null;
  readonly effort?: EffortLevel | null;
  readonly harness?: HarnessId;
  readonly routeId?: string | null;
  readonly providerId?: string | null;
  readonly accountId?: string | null;
  readonly notifyOnComplete?: boolean;
  readonly attachments?: readonly ImageAttachment[];
}

export const ContinueManagedHarnessBodySchema = z.object({
  text: z.string().max(100_000).default(''),
  model: z.string().trim().min(1).nullable().optional(),
  effort: EffortLevelSchema.nullable().optional(),
  harness: HarnessIdSchema.optional(),
  routeId: z.string().trim().min(1).nullable().optional(),
  providerId: z.string().trim().min(1).nullable().optional(),
  accountId: z.string().trim().min(1).nullable().optional(),
  notifyOnComplete: z.boolean().optional(),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
}).refine((d) => d.text.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
  message: 'Continuation text or attachments must be non-empty.',
});

export interface ContinueManagedHarnessResult {
  readonly outcome: 'steered' | 'continued';
  readonly continuationTier?: ManagedHarnessContinuationTier;
  readonly runId: string;
  readonly run?: ManagedHarnessRunRecord;
  readonly steerResult?: SteerManagedHarnessResult;
}

export interface SteerManagedHarnessOptions {
  readonly queueOnFallback?: boolean;
  readonly attachments?: readonly ImageAttachment[];
}

export const SteerManagedHarnessBodySchema = z.object({
  text: z.string().max(100_000).default(''),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
}).refine((d) => d.text.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
  message: 'Steer text or attachments must be non-empty.',
});

export interface SteerManagedHarnessResult {
  readonly runId: string;
  readonly ok: boolean;
  readonly outcome: 'injected' | 'fallback_queued' | 'not_running';
  readonly reason?: string;
}

export interface DaemonManagedHarnessFacade {
  spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord>;
  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[];
  listManagedHarnessesSlim?(conversationId?: string, options?: ListManagedHarnessesOptions): ManagedHarnessRunRecord[];
  listRunningManagedHarnesses?(conversationId?: string): ManagedHarnessRunRecord[];
  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined;
  steerManagedHarness(runId: string, text: string, options?: SteerManagedHarnessOptions): Promise<SteerManagedHarnessResult>;
  continueManagedHarness?(runId: string, text: string, options?: ContinueManagedHarnessOptions): Promise<ContinueManagedHarnessResult>;
  abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord>;
  waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]>;
}

const SLIM_PROMPT_PREVIEW_CHARS = 512;
const SLIM_OUTPUT_TAIL_CHARS = 2048;
const SLIM_TOOL_SUMMARY_CHARS = 240;

export function truncateManagedPreview(raw: string | undefined | null, maxChars: number): string {
  const s = typeof raw === 'string' ? raw : '';
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function tailManagedPreview(raw: string | undefined | null, maxChars: number): string {
  const s = typeof raw === 'string' ? raw : '';
  if (s.length <= maxChars) return s;
  return `…${s.slice(s.length - Math.max(0, maxChars - 1))}`;
}

export function extractLatestToolMeta(
  toolCalls: readonly NormalizedToolCall[],
): { latestToolName: string | null; latestToolSummary: string | null } {
  if (toolCalls.length === 0) return { latestToolName: null, latestToolSummary: null };
  const last = toolCalls[toolCalls.length - 1]!;
  const latestToolName = last.toolName || last.canonicalName || null;
  const rawSummary = typeof last.summary === 'string' && last.summary.trim()
    ? last.summary.trim()
    : latestToolName ?? '';
  const latestToolSummary = rawSummary ? truncateManagedPreview(rawSummary, SLIM_TOOL_SUMMARY_CHARS) : null;
  return { latestToolName, latestToolSummary };
}

function compactSingleToolCall(call: NormalizedToolCall): NormalizedToolCall {
  const summary = typeof call.summary === 'string' && call.summary.trim()
    ? truncateManagedPreview(call.summary.trim(), SLIM_TOOL_SUMMARY_CHARS)
    : undefined;
  return {
    toolCallId: call.toolCallId,
    canonicalName: call.canonicalName,
    kind: call.kind,
    ...(call.serverName ? { serverName: call.serverName } : {}),
    toolName: call.toolName,
    arguments: {},
    status: call.status,
    ...(summary ? { summary } : {}),
  };
}

export function toSlimManagedHarnessRun(
  record: ManagedHarnessRunRecord,
  options?: { readonly keepLatestToolCall?: boolean },
): ManagedHarnessRunRecord {
  const calls = record.toolCalls ?? [];
  const meta = extractLatestToolMeta(calls);
  const toolCallCount = record.toolCallCount ?? calls.length;
  const latestToolName = record.latestToolName !== undefined ? record.latestToolName : meta.latestToolName;
  const latestToolSummary = record.latestToolSummary !== undefined ? record.latestToolSummary : meta.latestToolSummary;
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : undefined;
  const slimCalls = options?.keepLatestToolCall && lastCall ? [compactSingleToolCall(lastCall)] : [];
  const isRunning = record.status === 'running';
  const textTail = isRunning && record.textBuffer ? tailManagedPreview(record.textBuffer, SLIM_OUTPUT_TAIL_CHARS) : '';
  const finalSource = record.finalOutput ?? (!isRunning && record.textBuffer ? record.textBuffer : null);
  const finalOutput = finalSource !== null ? tailManagedPreview(finalSource, SLIM_OUTPUT_TAIL_CHARS) : null;
  const { segments: _omittedSegments, ...rest } = record;
  return {
    ...rest,
    prompt: truncateManagedPreview(record.prompt, SLIM_PROMPT_PREVIEW_CHARS),
    thinkingBuffer: '',
    textBuffer: textTail,
    toolCalls: slimCalls,
    finalOutput,
    detailsOmitted: true,
    toolCallCount,
    latestToolName,
    latestToolSummary,
  };
}

export interface ManagedRunSyncCoordinator {
  getCached(runId: string): ManagedHarnessRunRecord | undefined;
  overlayRuns(runs: ManagedHarnessRunRecord[], conversationId?: string, slim?: boolean): ManagedHarnessRunRecord[];
  overlayRunning(runs: ManagedHarnessRunRecord[], conversationId?: string): ManagedHarnessRunRecord[];
  persistAndEmit(record: ManagedHarnessRunRecord, immediatePersist?: boolean): void;
  flushAll(): void;
  dispose(): void;
}

export function createManagedRunSyncCoordinator(deps: {
  readonly persistRun: (record: ManagedHarnessRunRecord) => void;
  readonly emitSlimRun: (slim: ManagedHarnessRunRecord) => void;
  readonly persistDebounceMs?: number;
  readonly sseCoalesceMs?: number;
}): ManagedRunSyncCoordinator {
  const persistMs = deps.persistDebounceMs ?? 750;
  const sseMs = deps.sseCoalesceMs ?? 300;
  const cache = new Map<string, ManagedHarnessRunRecord>();
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dirty = new Set<string>();
  const sseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSse = new Map<string, { slim: ManagedHarnessRunRecord; stateKey: string }>();
  const lastSseAt = new Map<string, number>();
  const lastSseState = new Map<string, string>();
  const state = { persistMs, sseMs, cache, persistTimers, dirty, sseTimers, pendingSse, lastSseAt, lastSseState, deps };
  return buildSyncCoordinatorApi(state);
}

type SyncCoordState = {
  persistMs: number; sseMs: number;
  cache: Map<string, ManagedHarnessRunRecord>; persistTimers: Map<string, ReturnType<typeof setTimeout>>;
  dirty: Set<string>; sseTimers: Map<string, ReturnType<typeof setTimeout>>;
  pendingSse: Map<string, { slim: ManagedHarnessRunRecord; stateKey: string }>;
  lastSseAt: Map<string, number>; lastSseState: Map<string, string>;
  deps: { readonly persistRun: (r: ManagedHarnessRunRecord) => void; readonly emitSlimRun: (s: ManagedHarnessRunRecord) => void };
};

function flushRunSync(s: SyncCoordState, runId: string, override?: ManagedHarnessRunRecord): void {
  const t = s.persistTimers.get(runId);
  if (t !== undefined) { clearTimeout(t); s.persistTimers.delete(runId); }
  s.dirty.delete(runId);
  const rec = override ?? s.cache.get(runId);
  if (rec) s.deps.persistRun(rec);
}

function schedulePersistSync(s: SyncCoordState, runId: string): void {
  s.dirty.add(runId);
  if (s.persistTimers.has(runId)) return;
  const t = setTimeout(() => { s.persistTimers.delete(runId); if (s.dirty.has(runId)) flushRunSync(s, runId); }, s.persistMs);
  t.unref?.();
  s.persistTimers.set(runId, t);
}

function emitSseSyncNow(s: SyncCoordState, slim: ManagedHarnessRunRecord, stateKey: string): void {
  const t = s.sseTimers.get(slim.runId);
  if (t !== undefined) { clearTimeout(t); s.sseTimers.delete(slim.runId); }
  s.pendingSse.delete(slim.runId);
  s.lastSseAt.set(slim.runId, Date.now());
  s.lastSseState.set(slim.runId, stateKey);
  s.deps.emitSlimRun(slim);
}

function emitCoalescedSync(s: SyncCoordState, record: ManagedHarnessRunRecord, terminal: boolean): void {
  const slim = toSlimManagedHarnessRun(record, { keepLatestToolCall: true });
  const stateKey = `${record.status}:${record.daemonSessionId}:${record.agyAccountId ?? ''}`;
  const elapsed = Date.now() - (s.lastSseAt.get(record.runId) ?? 0);
  if (terminal || s.lastSseState.get(record.runId) !== stateKey || elapsed >= s.sseMs) { emitSseSyncNow(s, slim, stateKey); return; }
  s.pendingSse.set(record.runId, { slim, stateKey });
  if (s.sseTimers.has(record.runId)) return;
  const t = setTimeout(() => {
    s.sseTimers.delete(record.runId);
    const p = s.pendingSse.get(record.runId);
    if (p) emitSseSyncNow(s, p.slim, p.stateKey);
  }, Math.max(10, s.sseMs - elapsed));
  t.unref?.();
  s.sseTimers.set(record.runId, t);
}

function buildSyncCoordinatorApi(s: SyncCoordState): ManagedRunSyncCoordinator {
  const flushAll = () => {
    for (const t of s.persistTimers.values()) clearTimeout(t);
    s.persistTimers.clear();
    for (const runId of s.dirty) { const rec = s.cache.get(runId); if (rec) s.deps.persistRun(rec); }
    s.dirty.clear();
  };
  return {
    getCached: (runId) => s.cache.get(runId),
    overlayRuns: (runs, conversationId, slim = false) => {
      const byId = new Map(runs.map((r) => [r.runId, r]));
      for (const [id, c] of s.cache) {
        if (!conversationId || c.parentConversationId === conversationId) byId.set(id, slim ? toSlimManagedHarnessRun(c) : c);
      }
      return Array.from(byId.values());
    },
    overlayRunning: (runs, conversationId) => {
      const byId = new Map(runs.map((r) => [r.runId, r]));
      for (const [id, c] of s.cache) {
        if (conversationId && c.parentConversationId !== conversationId) continue;
        if (c.status === 'running') byId.set(id, toSlimManagedHarnessRun(c));
        else byId.delete(id);
      }
      return Array.from(byId.values());
    },
    persistAndEmit: (record, immediatePersist = false) => {
      const terminal = record.status !== 'running';
      s.cache.set(record.runId, record);
      if (immediatePersist || terminal) { flushRunSync(s, record.runId, record); if (terminal) s.cache.delete(record.runId); }
      else schedulePersistSync(s, record.runId);
      emitCoalescedSync(s, record, terminal);
    },
    flushAll,
    dispose: () => {
      for (const t of s.sseTimers.values()) clearTimeout(t);
      s.sseTimers.clear(); s.pendingSse.clear();
      flushAll();
      s.cache.clear(); s.lastSseAt.clear(); s.lastSseState.clear();
    },
  };
}
