/**
 * Purpose: Broker-managed child harness tools.* APIs for codemode (spawn, wait, list, read, message, steer, abort).
 * Context: Provides session-scoped child harness orchestration backed by a ManagedHarnessToolBridge implementation.
 * Exports/Usage: Export createCodemodeHarnessTools, ManagedHarnessToolBridge, CodemodeHarnessTools, and harness DTO types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS) and ../contracts.ts.
 */
import { EFFORT_LEVELS, HARNESS_IDS, SessionPermissionModeSchema } from '../contracts.ts';
import type { EffortLevel, HarnessId, SessionPermissionMode } from '../contracts.ts';
import { assertPlainObjectInput } from './input-guards.ts';

export const DEFAULT_WAIT_HARNESS_CHUNK_MS = 45_000;
export const MAX_SAFE_WAIT_HARNESS_CHUNK_MS = 55_000;

export type ManagedHarnessWakePolicy = 'each' | 'on_error_or_wave_idle' | 'never';

export type ManagedHarnessContinuationTier =
  | 'steered'
  | 'in_place_reuse'
  | 'in_place_hot_switch'
  | 'cold_continue';

export interface SpawnHarnessInput {
  harness?: HarnessId;
  role?: string;
  title?: string;
  prompt: string;
  cwd?: string;
  model?: string;
  providerId?: string;
  routeId?: string;
  accountId?: string;
  effort?: EffortLevel;
  permissionMode?: SessionPermissionMode;
  systemPrompt?: string;
  agentName?: string;
  readonly affairKey?: string;
  waveId?: string;
  wakePolicy?: ManagedHarnessWakePolicy;
  wait?: boolean;
  timeoutMs?: number;
  notifyOnComplete?: boolean;
}

export interface MessageHarnessInput {
  runId: string;
  text: string;
  model?: string | null;
  routeId?: string | null;
  providerId?: string | null;
  accountId?: string | null;
  effort?: EffortLevel;
  harness?: HarnessId;
  notifyOnComplete?: boolean;
}

export interface ManagedHarnessMessageResult {
  runId: string;
  ok: boolean;
  outcome: 'steered' | 'continued' | 'not_running';
  continuationTier?: ManagedHarnessContinuationTier;
  status?: 'running' | 'completed' | 'failed' | 'aborted';
  resolvedModel?: string;
  harness?: HarnessId;
  agyAccountId?: string | null;
  reason?: string;
}

export interface ManagedHarnessSpawnResult {
  runId: string;
  daemonSessionId: string;
  harness: HarnessId;
  role: string;
  title: string;
  resolvedModel: string;
  modelSource: string;
  permissionMode?: SessionPermissionMode;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  brokerManaged: true;
  providerId?: string | null;
  agyAccountId?: string | null;
  geminiDir?: string | null;
  finalOutput?: string | null;
  errorMessage?: string | null;
  durationMs?: number | null;
}

export interface ManagedHarnessWaitSummary {
  runId: string;
  harness: HarnessId;
  role: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  resolvedModel: string;
  durationMs: number | null;
  contextTokens: number;
  finalOutput: string | null;
  errorMessage: string | null;
  providerId?: string | null;
  agyAccountId?: string | null;
  geminiDir?: string | null;
  timedOut?: boolean;
}

export interface ManagedHarnessReadResult {
  runId: string;
  daemonSessionId: string;
  harness: HarnessId;
  role: string;
  title: string;
  resolvedModel: string;
  modelSource: string;
  permissionMode?: SessionPermissionMode;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  brokerManaged: true;
  contextTokens: number;
  durationMs: number | null;
  toolCallCount: number;
  recentToolCalls: Array<{ toolCallId: string; toolName: string; status: string }>;
  thinkingTail: string;
  textTail: string;
  finalOutput: string | null;
  errorMessage: string | null;
  providerId?: string | null;
  agyAccountId?: string | null;
  geminiDir?: string | null;
  warmIdle?: boolean;
}

export interface ManagedHarnessListItem {
  runId: string;
  daemonSessionId: string;
  harness: HarnessId;
  role: string;
  title: string;
  resolvedModel: string;
  permissionMode?: SessionPermissionMode;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  brokerManaged: true;
  contextTokens: number;
  durationMs: number | null;
  startedAt: string;
  updatedAt: string;
  warmIdle?: boolean;
}

export interface ManagedHarnessSteerResult {
  runId: string;
  ok: boolean;
  outcome: 'injected' | 'fallback_queued' | 'not_running';
  reason?: string;
}

export interface ManagedHarnessAbortResult {
  runId: string;
  ok: boolean;
  status: 'aborted' | 'completed' | 'failed';
}

export interface ManagedHarnessToolBridge {
  spawnHarness(input: SpawnHarnessInput): Promise<ManagedHarnessSpawnResult>;
  waitHarnesses(input: { runIds: string[]; timeoutMs?: number }): Promise<ManagedHarnessWaitSummary[]>;
  listHarnesses(): Promise<ManagedHarnessListItem[]>;
  readHarness(input: { runId: string }): Promise<ManagedHarnessReadResult>;
  messageHarness?(input: MessageHarnessInput): Promise<ManagedHarnessMessageResult>;
  steerHarness(input: { runId: string; text: string }): Promise<ManagedHarnessSteerResult>;
  abortHarness(input: { runId: string }): Promise<ManagedHarnessAbortResult>;
}

export interface CodemodeHarnessTools {
  spawn_harness(input: SpawnHarnessInput): Promise<ManagedHarnessSpawnResult>;
  wait_harness(input: { runIds?: string[]; runId?: string; timeoutMs?: number }): Promise<ManagedHarnessWaitSummary[]>;
  list_harnesses(): Promise<ManagedHarnessListItem[]>;
  read_harness(input: { runId: string }): Promise<ManagedHarnessReadResult>;
  message_harness(input: MessageHarnessInput): Promise<ManagedHarnessMessageResult>;
  steer_harness(input: { runId: string; text: string }): Promise<ManagedHarnessSteerResult>;
  abort_harness(input: { runId: string }): Promise<ManagedHarnessAbortResult>;
}

function requireBridge(bridge?: ManagedHarnessToolBridge): ManagedHarnessToolBridge {
  if (!bridge) {
    throw new Error('Managed harness bridge is not configured for this session.');
  }
  return bridge;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Expected non-empty string for "${field}".`);
  }
  return value.trim();
}

function validateOptionalTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('Expected positive finite number for "timeoutMs".');
  }
  return value;
}

function validateOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`Expected boolean for "${field}".`);
  }
  return value;
}

const VALID_EFFORTS = new Set<string>(EFFORT_LEVELS);
const VALID_HARNESSES = new Set<string>(HARNESS_IDS);

function normalizeOptionalTrimmedString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Expected string for "${field}".`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalNullableTrimmedString(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`Expected string or null for "${field}".`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateEnumString<T extends string>(value: unknown, allowed: ReadonlySet<string>, field: string): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value)) {
    const valid = [...allowed].map((v) => `"${v}"`).join(' | ');
    throw new Error(`Invalid "${field}": "${String(value)}". Expected ${valid}.`);
  }
  return value as T;
}

function normalizeOptionalWakePolicy(value: unknown): ManagedHarnessWakePolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error('Expected string for "wakePolicy" ("each" | "on_error_or_wave_idle" | "never").');
  }
  const normalized = value.trim().toLowerCase();
  const mapped = normalized === 'all_settled' || normalized === 'wave' ? 'on_error_or_wave_idle' : normalized;
  if (mapped !== 'each' && mapped !== 'on_error_or_wave_idle' && mapped !== 'never') {
    throw new Error(`Invalid "wakePolicy": "${value}". Expected "each", "on_error_or_wave_idle", or "never".`);
  }
  return mapped;
}

function pickDefined<T extends object>(entries: ReadonlyArray<readonly [keyof T, unknown]>): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) out[key as string] = value;
  }
  return out as Partial<T>;
}

function normalizeSpawnInput(input: SpawnHarnessInput): SpawnHarnessInput {
  assertPlainObjectInput('spawn_harness', input);
  const {
    affairKey: _rawAffairKey,
    providerId: _rawProviderId,
    routeId: _rawRouteId,
    accountId: _rawAccountId,
    waveId: _rawWaveId,
    wakePolicy: _rawWakePolicy,
    timeoutMs: _rawTimeoutMs,
    notifyOnComplete: _rawNotifyOnComplete,
    permissionMode: _rawPermissionMode,
    ...rest
  } = input;
  return {
    ...rest,
    prompt: requireNonEmptyString(input.prompt, 'prompt'),
    ...pickDefined<SpawnHarnessInput>([
      ['permissionMode', input.permissionMode !== undefined ? SessionPermissionModeSchema.parse(input.permissionMode) : undefined],
      ['timeoutMs', validateOptionalTimeoutMs(input.timeoutMs)],
      ['notifyOnComplete', validateOptionalBoolean(input.notifyOnComplete, 'notifyOnComplete')],
      ['affairKey', normalizeOptionalTrimmedString(input.affairKey, 'affairKey')],
      ['providerId', normalizeOptionalTrimmedString(input.providerId, 'providerId')],
      ['routeId', normalizeOptionalTrimmedString(input.routeId, 'routeId')],
      ['accountId', normalizeOptionalTrimmedString(input.accountId, 'accountId')],
      ['waveId', normalizeOptionalTrimmedString(input.waveId, 'waveId')],
      ['wakePolicy', normalizeOptionalWakePolicy(input.wakePolicy)],
    ]),
  };
}

function normalizeMessageInput(input: MessageHarnessInput): MessageHarnessInput {
  assertPlainObjectInput('message_harness', input);
  return {
    runId: requireNonEmptyString(input.runId, 'runId'),
    text: requireNonEmptyString(input.text, 'text'),
    ...pickDefined<MessageHarnessInput>([
      ['model', normalizeOptionalNullableTrimmedString(input.model, 'model')],
      ['routeId', normalizeOptionalNullableTrimmedString(input.routeId, 'routeId')],
      ['providerId', normalizeOptionalNullableTrimmedString(input.providerId, 'providerId')],
      ['accountId', normalizeOptionalNullableTrimmedString(input.accountId, 'accountId')],
      ['effort', validateEnumString<EffortLevel>(input.effort, VALID_EFFORTS, 'effort')],
      ['harness', validateEnumString<HarnessId>(input.harness, VALID_HARNESSES, 'harness')],
      ['notifyOnComplete', validateOptionalBoolean(input.notifyOnComplete, 'notifyOnComplete')],
    ]),
  };
}

function normalizeWaitInput(input: { runIds?: string[]; runId?: string; timeoutMs?: number }): {
  runIds: string[];
  timeoutMs: number;
} {
  assertPlainObjectInput('wait_harness', input);
  const rawRunIds = Array.isArray(input.runIds)
    ? input.runIds
    : typeof input.runId === 'string' && input.runId.trim().length > 0
      ? [input.runId]
      : undefined;
  if (!rawRunIds || rawRunIds.length === 0) {
    throw new Error('wait_harness requires a non-empty "runIds" array (or shorthand "runId" string).');
  }
  const runIds = rawRunIds.map((id) => requireNonEmptyString(id, 'runIds[]'));
  const requestedTimeoutMs = validateOptionalTimeoutMs(input.timeoutMs) ?? DEFAULT_WAIT_HARNESS_CHUNK_MS;
  const timeoutMs = Math.min(requestedTimeoutMs, MAX_SAFE_WAIT_HARNESS_CHUNK_MS);
  return {
    runIds,
    timeoutMs,
  };
}

export function createCodemodeHarnessTools(bridge?: ManagedHarnessToolBridge): CodemodeHarnessTools {
  return {
    async spawn_harness(input) {
      const normalized = normalizeSpawnInput(input);
      return requireBridge(bridge).spawnHarness(normalized);
    },
    async wait_harness(input) {
      const normalized = normalizeWaitInput(input);
      return requireBridge(bridge).waitHarnesses(normalized);
    },
    async list_harnesses() {
      return requireBridge(bridge).listHarnesses();
    },
    async read_harness(input) {
      assertPlainObjectInput('read_harness', input);
      const runId = requireNonEmptyString(input.runId, 'runId');
      return requireBridge(bridge).readHarness({ runId });
    },
    async message_harness(input) {
      const normalized = normalizeMessageInput(input);
      const activeBridge = requireBridge(bridge);
      if (activeBridge.messageHarness) {
        return activeBridge.messageHarness(normalized);
      }
      const res = await activeBridge.steerHarness({ runId: normalized.runId, text: normalized.text });
      return {
        runId: res.runId,
        ok: res.ok,
        outcome: res.outcome === 'not_running' ? 'not_running' : 'steered',
        ...(res.outcome === 'not_running' ? {} : { continuationTier: 'steered' as const }),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
      };
    },
    async steer_harness(input) {
      assertPlainObjectInput('steer_harness', input);
      const runId = requireNonEmptyString(input.runId, 'runId');
      const text = requireNonEmptyString(input.text, 'text');
      return requireBridge(bridge).steerHarness({ runId, text });
    },
    async abort_harness(input) {
      assertPlainObjectInput('abort_harness', input);
      const runId = requireNonEmptyString(input.runId, 'runId');
      return requireBridge(bridge).abortHarness({ runId });
    },
  };
}
