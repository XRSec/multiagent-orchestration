/**
 * Purpose: Broker-managed child harness tools.* APIs for codemode (spawn, wait, list, read, steer, abort).
 * Context: Provides session-scoped child harness orchestration backed by a ManagedHarnessToolBridge implementation.
 * Exports/Usage: Export createCodemodeHarnessTools, ManagedHarnessToolBridge, CodemodeHarnessTools, and harness DTO types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS) and ../contracts.ts.
 */
import { SessionPermissionModeSchema } from '../contracts.ts';
import type { EffortLevel, HarnessId, SessionPermissionMode } from '../contracts.ts';

export const DEFAULT_WAIT_HARNESS_CHUNK_MS = 45_000;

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
  wait?: boolean;
  timeoutMs?: number;
  notifyOnComplete?: boolean;
}

export interface ManagedHarnessSpawnResult {
  runId: string;
  daemonSessionId: string;
  harness: HarnessId;
  role: string;
  title: string;
  resolvedModel: string;
  modelSource: string;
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
}

export interface ManagedHarnessListItem {
  runId: string;
  daemonSessionId: string;
  harness: HarnessId;
  role: string;
  title: string;
  resolvedModel: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  brokerManaged: true;
  contextTokens: number;
  durationMs: number | null;
  startedAt: string;
  updatedAt: string;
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
  steerHarness(input: { runId: string; text: string }): Promise<ManagedHarnessSteerResult>;
  abortHarness(input: { runId: string }): Promise<ManagedHarnessAbortResult>;
}

export interface CodemodeHarnessTools {
  spawn_harness(input: SpawnHarnessInput): Promise<ManagedHarnessSpawnResult>;
  wait_harness(input: { runIds: string[]; timeoutMs?: number }): Promise<ManagedHarnessWaitSummary[]>;
  list_harnesses(): Promise<ManagedHarnessListItem[]>;
  read_harness(input: { runId: string }): Promise<ManagedHarnessReadResult>;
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

function normalizeOptionalTrimmedString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Expected string for "${field}".`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSpawnInput(input: SpawnHarnessInput): SpawnHarnessInput {
  if (!input || typeof input !== 'object') {
    throw new Error('spawn_harness requires an input object.');
  }
  const prompt = requireNonEmptyString(input.prompt, 'prompt');
  const timeoutMs = validateOptionalTimeoutMs(input.timeoutMs);
  const notifyOnComplete = validateOptionalBoolean(input.notifyOnComplete, 'notifyOnComplete');
  const affairKey = normalizeOptionalTrimmedString(input.affairKey, 'affairKey');
  const providerId = normalizeOptionalTrimmedString(input.providerId, 'providerId');
  const routeId = normalizeOptionalTrimmedString(input.routeId, 'routeId');
  const accountId = normalizeOptionalTrimmedString(input.accountId, 'accountId');
  const {
    affairKey: _rawAffairKey,
    providerId: _rawProviderId,
    routeId: _rawRouteId,
    accountId: _rawAccountId,
    ...rest
  } = input;
  return {
    ...rest,
    ...(input.permissionMode !== undefined ? { permissionMode: SessionPermissionModeSchema.parse(input.permissionMode) } : {}),
    prompt,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
    ...(affairKey !== undefined ? { affairKey } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(routeId !== undefined ? { routeId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
  };
}

function normalizeWaitInput(input: { runIds: string[]; timeoutMs?: number }): {
  runIds: string[];
  timeoutMs: number;
} {
  if (!input || !Array.isArray(input.runIds) || input.runIds.length === 0) {
    throw new Error('wait_harness requires a non-empty "runIds" array.');
  }
  const runIds = input.runIds.map((id) => requireNonEmptyString(id, 'runIds[]'));
  const timeoutMs = validateOptionalTimeoutMs(input.timeoutMs) ?? DEFAULT_WAIT_HARNESS_CHUNK_MS;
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
      const runId = requireNonEmptyString(input?.runId, 'runId');
      return requireBridge(bridge).readHarness({ runId });
    },
    async steer_harness(input) {
      const runId = requireNonEmptyString(input?.runId, 'runId');
      const text = requireNonEmptyString(input?.text, 'text');
      return requireBridge(bridge).steerHarness({ runId, text });
    },
    async abort_harness(input) {
      const runId = requireNonEmptyString(input?.runId, 'runId');
      return requireBridge(bridge).abortHarness({ runId });
    },
  };
}
