/**
 * Purpose: Antigravity 1M working budget calibration, prompt envelope ordering, compaction snapshots, and config diagnostics.
 * Context: Keeps agy-session-helpers, agy-session-handle, and agy-adapter under 500L with pure calibration & diagnostics helpers.
 * Exports/Usage: Export calibrateAgyContextWindow, parseAgyAutoCompactOverride, normalizeAgyPromptEnvelopeOrder, classifyAcpConfigRpcFailure, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ./acp-stdio-transport.ts, ./agy-acp-fork.ts, ./agy-session-helpers.ts.
 */
import type { SessionPermissionMode, SessionRuntimeConfigPatch } from '../contracts.ts';
import type { AcpRpcError, AcpTransport } from './acp-stdio-transport.ts';
import { extractResolvedModelId } from './agy-acp-fork.ts';
import type { AcpConfigOption, DistributiveEventPayload } from './agy-session-helpers.ts';

export const AGY_RAW_1M_CONTEXT_WINDOW = 1_048_576;
export const AGY_STANDARD_1M_CONTEXT_WINDOW = 1_000_000;
export const AGY_GEMINI4_WORKING_BUDGET = 512_000;
export const AGY_CLAUDE55_WORKING_BUDGET = 840_000;
export const AGY_DEFAULT_FALLBACK_COMPACT_ENV = '650K';
export const AGY_CHECKPOINT_STEP_TYPE = 23;
export const AGY_COMPACTION_RECOVERY_HINT =
  '[Compaction Recovery Context] Earlier conversation history was compacted. Re-read referenced files or tool outputs before assuming prior state.';

export interface AgyContextSnapshot {
  readonly modelId?: string;
  readonly workingBudgetTokens?: number;
  readonly rawContextWindowTokens?: number;
  readonly latestContextTokens?: number;
  readonly utilizationRatio?: number;
  readonly compactionCount: number;
  readonly lastCompactedAt?: string;
  readonly checkpointDetected?: boolean;
  readonly configDiagnosticsCount?: number;
}

export interface AgyConfigDiagnostic {
  readonly kind: 'unsupported' | 'rpc_failure' | 'verification_mismatch';
  readonly method: 'session/set_config_option' | 'session/set_model' | 'session/set_mode';
  readonly setting: 'model' | 'effort' | 'permission_mode';
  readonly requestedValue: string;
  readonly resolvedValue?: string;
  readonly configId?: string;
  readonly rpcCode?: number;
  readonly errorCode?: string;
  readonly message: string;
  readonly timestamp: string;
}

const GEMINI4_MODEL_RE = /^(?:gemini-4(?:[.-]|$)|gemini-pro-orchestrator(?:[.-]|$))/;
const CLAUDE55_MODEL_RE = /^claude-(?:(?:opus|sonnet|haiku)-)?5[.-]5\b/;
const COMPACT_ENV_RE = /^(\d+(?:\.\d+)?)\s*([km])?$/i;
const USER_REQUEST_BLOCK_RE = /<USER_REQUEST\b[^>]*>[\s\S]*?<\/USER_REQUEST>/i;
const CONTEXT_ENVELOPE_PREFIX_RE =
  /^\s*(?:<(?:group_blackboard|companion_brief|CONTEXT_SUMMARY|epoch_handoff|group_roster|group_affairs|group_affairs_delta|affairs|active_affairs|workflow_state|perceived_intent|requested_skills|referenced_chat_messages|partner_companion_memory|partner_group_private_memory|group_role_charter|partner_memory|workspace_roster|ADDITIONAL_METADATA)\b[^>]*>[\s\S]*?<\/[a-zA-Z0-9_-]+>\s*)+$/;
const COMPACTION_UPDATE_TYPES = new Set(['compact', 'compact_boundary', 'compaction', 'checkpoint', 'checkpoint_created']);
const UNSUPPORTED_MSG_RE =
  /\bmethod\s+not\s+found\b|\bnot\s+supported\b|\bunsupported(?:\s+(?:config|option|method))?\b|\bunknown\s+(?:config|option|method)\b|\binvalid\s+config\b/i;
const EFFORT_SUFFIX_RE = /-(?:default|low|medium|high|xhigh|max|minimal|none)$/i;

function normalizeModelToken(modelId?: string): string {
  return modelId?.trim().toLowerCase().split('/').pop() ?? '';
}

export function parseAgyAutoCompactOverride(raw?: string | number | null): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/[_,]/g, '');
  if (!cleaned) return undefined;
  const match = COMPACT_ENV_RE.exec(cleaned);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const suffix = match[2]?.toLowerCase();
  const scale = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const total = Math.floor(num * scale);
  return total > 0 ? total : undefined;
}

export function resolveAgyModelFamilyWorkingBudget(modelId?: string): number | undefined {
  const normalized = normalizeModelToken(modelId);
  if (!normalized) return undefined;
  if (GEMINI4_MODEL_RE.test(normalized)) return AGY_GEMINI4_WORKING_BUDGET;
  if (CLAUDE55_MODEL_RE.test(normalized)) return AGY_CLAUDE55_WORKING_BUDGET;
  return undefined;
}

export function resolveAgyDefaultAutoCompactEnv(modelId?: string): string {
  const budget = resolveAgyModelFamilyWorkingBudget(modelId);
  if (budget === AGY_GEMINI4_WORKING_BUDGET) return '512K';
  if (budget === AGY_CLAUDE55_WORKING_BUDGET) return '840K';
  return AGY_DEFAULT_FALLBACK_COMPACT_ENV;
}

export function calibrateAgyContextWindow(input: {
  readonly contextWindow?: number;
  readonly modelId?: string;
  readonly autoCompactOverride?: string | number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): number | undefined {
  const rawWindow =
    typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? Math.floor(input.contextWindow)
      : undefined;
  const explicitOverride = parseAgyAutoCompactOverride(
    input.autoCompactOverride ?? input.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
  );
  if (explicitOverride !== undefined) {
    if (rawWindow !== undefined && rawWindow < AGY_STANDARD_1M_CONTEXT_WINDOW) {
      return Math.min(rawWindow, explicitOverride);
    }
    return explicitOverride;
  }
  const familyBudget = resolveAgyModelFamilyWorkingBudget(input.modelId);
  if (rawWindow === AGY_RAW_1M_CONTEXT_WINDOW || rawWindow === AGY_STANDARD_1M_CONTEXT_WINDOW) {
    return familyBudget ?? rawWindow;
  }
  return rawWindow ?? familyBudget;
}

export function normalizeAgyPromptEnvelopeOrder(text: string): string {
  const match = USER_REQUEST_BLOCK_RE.exec(text);
  if (!match || match.index === 0) return text;
  const prefix = text.slice(0, match.index);
  if (!CONTEXT_ENVELOPE_PREFIX_RE.test(prefix)) return text;
  const suffix = text.slice(match.index + match[0].length).trim();
  const trailing = [prefix.trim(), suffix].filter(Boolean).join('\n\n');
  return trailing ? `${match[0].trim()}\n\n${trailing}` : match[0].trim();
}

export function buildAgyPromptEnvelope(input: {
  readonly userRequest: string;
  readonly trailingBlocks?: readonly string[];
  readonly compactionRecoveryHint?: string | boolean;
  readonly wrapUserRequest?: boolean;
}): string {
  const userTrimmed = input.userRequest.trim();
  const userSection = input.wrapUserRequest ? `<USER_REQUEST>\n${userTrimmed}\n</USER_REQUEST>` : userTrimmed;
  const parts: string[] = [];
  if (userSection) parts.push(userSection);
  for (const block of input.trailingBlocks ?? []) {
    const trimmed = block.trim();
    if (trimmed) parts.push(trimmed);
  }
  if (input.compactionRecoveryHint === true) {
    parts.push(AGY_COMPACTION_RECOVERY_HINT);
  } else if (typeof input.compactionRecoveryHint === 'string' && input.compactionRecoveryHint.trim()) {
    parts.push(input.compactionRecoveryHint.trim());
  }
  return parts.join('\n\n');
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function parseAgyCompactionNotice(
  update: Record<string, unknown>,
  raw?: Record<string, unknown>,
): { trigger?: string; stepType?: number; message: string } | undefined {
  const kind =
    typeof update.sessionUpdate === 'string'
      ? update.sessionUpdate.trim().toLowerCase()
      : typeof update.type === 'string'
        ? update.type.trim().toLowerCase()
        : '';
  const rawStepType = update.stepType ?? update.step_type ?? raw?.stepType ?? raw?.step_type;
  const stepType = typeof rawStepType === 'number' && Number.isFinite(rawStepType) ? Math.floor(rawStepType) : undefined;
  const isCheckpointStep = stepType === AGY_CHECKPOINT_STEP_TYPE;
  if (!COMPACTION_UPDATE_TYPES.has(kind) && !isCheckpointStep) return undefined;
  const meta = asObj(update.compactMetadata ?? update.compact_metadata ?? update.metadata);
  const triggerRaw = update.trigger ?? meta?.trigger ?? (isCheckpointStep ? 'checkpoint' : undefined);
  const trigger = typeof triggerRaw === 'string' && triggerRaw.trim() ? triggerRaw.trim() : undefined;
  const msg = typeof update.message === 'string' && update.message.trim()
    ? update.message.trim()
    : `Context compacted${trigger ? ` (${trigger})` : ''}.`;
  return { ...(trigger ? { trigger } : {}), ...(stepType !== undefined ? { stepType } : {}), message: msg };
}

export function buildAgyContextSnapshot(input: {
  readonly modelId?: string;
  readonly rawContextWindowTokens?: number;
  readonly latestContextTokens?: number;
  readonly compactionCount: number;
  readonly lastCompactedAt?: string;
  readonly checkpointDetected?: boolean;
  readonly configDiagnosticsCount?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): AgyContextSnapshot {
  const workingBudgetTokens = calibrateAgyContextWindow({
    contextWindow: input.rawContextWindowTokens,
    modelId: input.modelId,
    env: input.env,
  });
  const utilizationRatio =
    workingBudgetTokens && workingBudgetTokens > 0 && input.latestContextTokens !== undefined
      ? Number((input.latestContextTokens / workingBudgetTokens).toFixed(4))
      : undefined;
  return {
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(workingBudgetTokens !== undefined ? { workingBudgetTokens } : {}),
    ...(input.rawContextWindowTokens !== undefined ? { rawContextWindowTokens: input.rawContextWindowTokens } : {}),
    ...(input.latestContextTokens !== undefined ? { latestContextTokens: input.latestContextTokens } : {}),
    ...(utilizationRatio !== undefined ? { utilizationRatio } : {}),
    compactionCount: input.compactionCount,
    ...(input.lastCompactedAt ? { lastCompactedAt: input.lastCompactedAt } : {}),
    ...(input.checkpointDetected ? { checkpointDetected: true } : {}),
    ...(input.configDiagnosticsCount ? { configDiagnosticsCount: input.configDiagnosticsCount } : {}),
  };
}

export function attachContextSnapshotToTurnError(
  payload: Extract<DistributiveEventPayload, { kind: 'turn_error' }>,
  snapshot: AgyContextSnapshot,
): DistributiveEventPayload {
  return Object.assign({}, payload, { contextSnapshot: snapshot }) as DistributiveEventPayload;
}

export function appendAgyConfigDiagnostics(input: {
  readonly target: AgyConfigDiagnostic[];
  readonly diagnostics: readonly AgyConfigDiagnostic[];
  readonly alreadyReported: boolean;
  readonly onDiagnostic?: (diag: AgyConfigDiagnostic) => void;
  readonly emitWarningNotice: (diag: AgyConfigDiagnostic) => void;
}): void {
  for (const diag of input.diagnostics) {
    if (input.target.length >= 64) input.target.shift();
    input.target.push(diag);
    if (!input.alreadyReported) reportAgyConfigDiagnostic(diag, input.onDiagnostic);
    if (diag.kind !== 'unsupported') input.emitWarningNotice(diag);
  }
}

export function buildAgyTurnEnvelopeOptions(
  text: string,
  pendingRecovery: boolean,
  customHint?: string,
): { normalizedText: string; options?: { trailingBlocks: readonly string[] } } {
  const normalizedText = normalizeAgyPromptEnvelopeOrder(text);
  if (!pendingRecovery) return { normalizedText };
  return { normalizedText, options: { trailingBlocks: [customHint ?? AGY_COMPACTION_RECOVERY_HINT] } };
}

export function isUnsupportedAcpConfigError(err: unknown): boolean {
  const rec = (err && typeof err === 'object' ? err : {}) as { code?: unknown; rpcCode?: unknown; message?: unknown };
  const rpcCode = typeof rec.rpcCode === 'number' ? rec.rpcCode : typeof rec.code === 'number' ? rec.code : undefined;
  const msg = err instanceof Error ? err.message : typeof rec.message === 'string' ? rec.message : String(err ?? '');
  if (rpcCode === -32601) return true;
  if (rpcCode === -32602 && UNSUPPORTED_MSG_RE.test(msg)) return true;
  return UNSUPPORTED_MSG_RE.test(msg);
}

export function classifyAcpConfigRpcFailure(input: {
  readonly err: unknown;
  readonly method: AgyConfigDiagnostic['method'];
  readonly setting: AgyConfigDiagnostic['setting'];
  readonly requestedValue: string;
  readonly configId?: string;
}): AgyConfigDiagnostic {
  const rec = (input.err && typeof input.err === 'object' ? input.err : {}) as Partial<AcpRpcError> & {
    code?: unknown;
    rpcCode?: unknown;
    message?: unknown;
  };
  const rpcCode = typeof rec.rpcCode === 'number' ? rec.rpcCode : typeof rec.code === 'number' ? rec.code : undefined;
  const errorCode = typeof rec.code === 'string' ? rec.code : undefined;
  const message = input.err instanceof Error ? input.err.message : typeof rec.message === 'string' ? rec.message : String(input.err);
  const kind = isUnsupportedAcpConfigError(input.err) ? 'unsupported' : 'rpc_failure';
  return {
    kind,
    method: input.method,
    setting: input.setting,
    requestedValue: input.requestedValue,
    ...(input.configId ? { configId: input.configId } : {}),
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    message,
    timestamp: new Date().toISOString(),
  };
}

function readConfigOptionCurrentValue(rawConfigOptions: unknown, keys: readonly string[]): string | undefined {
  if (!Array.isArray(rawConfigOptions)) return undefined;
  const targets = new Set(keys.map((k) => k.toLowerCase()));
  for (const item of rawConfigOptions) {
    const obj = asObj(item);
    if (!obj) continue;
    const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
    const category = typeof obj.category === 'string' ? obj.category.trim().toLowerCase() : '';
    if (!targets.has(id) && !targets.has(category)) continue;
    const val = typeof obj.currentValue === 'string' ? obj.currentValue : typeof obj.value === 'string' ? obj.value : '';
    if (val.trim()) return val.trim();
  }
  return undefined;
}

function extractAppliedSettingValue(
  setting: AgyConfigDiagnostic['setting'],
  rpcResult: unknown,
  configId?: string,
): string | undefined {
  if (setting === 'model') return extractResolvedModelId(rpcResult);
  const obj = asObj(rpcResult);
  if (!obj) return undefined;
  if (setting === 'effort') {
    return (
      readConfigOptionCurrentValue(obj.configOptions, [configId ?? '', 'thought_level', 'reasoning_effort']) ??
      (typeof obj.thoughtLevel === 'string' ? obj.thoughtLevel.trim() : undefined) ??
      (typeof obj.reasoningEffort === 'string' ? obj.reasoningEffort.trim() : undefined)
    ) || undefined;
  }
  return (
    readConfigOptionCurrentValue(obj.configOptions, [configId ?? '', 'mode']) ??
    (typeof obj.modeId === 'string' ? obj.modeId.trim() : undefined) ??
    (typeof obj.currentModeId === 'string' ? obj.currentModeId.trim() : undefined)
  ) || undefined;
}

export function verifyAppliedConfigOption(input: {
  readonly setting: AgyConfigDiagnostic['setting'];
  readonly method: AgyConfigDiagnostic['method'];
  readonly requestedValue: string;
  readonly configId?: string;
  readonly rpcResult: unknown;
}): AgyConfigDiagnostic | undefined {
  const resolved = extractAppliedSettingValue(input.setting, input.rpcResult, input.configId);
  if (!resolved) return undefined;
  const reqNorm =
    input.setting === 'model'
      ? input.requestedValue.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, '')
      : input.requestedValue.trim().toLowerCase();
  const resNorm =
    input.setting === 'model'
      ? resolved.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, '')
      : resolved.trim().toLowerCase();
  if (reqNorm === resNorm) return undefined;
  return {
    kind: 'verification_mismatch',
    method: input.method,
    setting: input.setting,
    requestedValue: input.requestedValue,
    resolvedValue: resolved,
    ...(input.configId ? { configId: input.configId } : {}),
    message: `AGY ${input.setting} mismatch after ${input.method}: requested "${input.requestedValue}", resolved "${resolved}".`,
    timestamp: new Date().toISOString(),
  };
}

export function reportAgyConfigDiagnostic(
  diag: AgyConfigDiagnostic,
  onDiagnostic?: (d: AgyConfigDiagnostic) => void,
): void {
  onDiagnostic?.(diag);
  if (diag.kind !== 'unsupported') {
    console.warn(`[agy-config] ${diag.kind} (${diag.method} ${diag.setting}): ${diag.message}`);
  }
}

export interface AgyConfigSyncOutcome {
  readonly diagnostics: AgyConfigDiagnostic[];
  readonly configOptions?: AcpConfigOption[];
}

function mapPermissionToWire(mode: SessionPermissionMode | 'plan'): 'default' | 'auto' | 'plan' {
  if (mode === 'plan') return 'plan';
  return mode === 'auto' ? 'auto' : 'default';
}

function parseConfigOpts(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    const obj = asObj(item);
    const id = typeof obj?.id === 'string' ? obj.id.trim() : '';
    if (!id) continue;
    const category = typeof obj?.category === 'string' ? obj.category.trim() : '';
    const val = typeof obj?.currentValue === 'string' ? obj.currentValue : typeof obj?.value === 'string' ? obj.value : '';
    out.push({ id, ...(category ? { category } : {}), ...(val.trim() ? { currentValue: val.trim() } : {}) });
  }
  return out;
}

async function runSingleConfigSyncCall(input: {
  readonly transport: AcpTransport;
  readonly method: AgyConfigDiagnostic['method'];
  readonly params: Record<string, unknown>;
  readonly setting: AgyConfigDiagnostic['setting'];
  readonly requestedValue: string;
  readonly configId?: string;
  readonly diagnostics: AgyConfigDiagnostic[];
  readonly onDiagnostic?: (diag: AgyConfigDiagnostic) => void;
}): Promise<AcpConfigOption[] | undefined> {
  try {
    const res = await input.transport.request(input.method, input.params);
    const mismatch = verifyAppliedConfigOption({
      setting: input.setting, method: input.method, requestedValue: input.requestedValue,
      configId: input.configId, rpcResult: res,
    });
    if (mismatch) {
      input.diagnostics.push(mismatch);
      reportAgyConfigDiagnostic(mismatch, input.onDiagnostic);
    }
    return parseConfigOpts(asObj(res)?.configOptions);
  } catch (err) {
    const diag = classifyAcpConfigRpcFailure({
      err, method: input.method, setting: input.setting, requestedValue: input.requestedValue, configId: input.configId,
    });
    input.diagnostics.push(diag);
    reportAgyConfigDiagnostic(diag, input.onDiagnostic);
    return undefined;
  }
}

export async function runAgySessionConfigSync(input: {
  readonly transport: AcpTransport;
  readonly sessionId: string;
  readonly configOptions: readonly AcpConfigOption[];
  readonly patch: SessionRuntimeConfigPatch;
  readonly onDiagnostic?: (diag: AgyConfigDiagnostic) => void;
}): Promise<AgyConfigSyncOutcome> {
  const { transport, sessionId, configOptions, patch, onDiagnostic } = input;
  const diagnostics: AgyConfigDiagnostic[] = [];
  let latestConfigOptions: AcpConfigOption[] | undefined;
  if (patch.permissionMode !== undefined) {
    const wireMode = mapPermissionToWire(patch.permissionMode);
    const modeOpt = configOptions.find((opt) => opt.category === 'mode' || opt.id === 'mode');
    latestConfigOptions = (await runSingleConfigSyncCall({
      transport, setting: 'permission_mode', requestedValue: wireMode, diagnostics, onDiagnostic,
      ...(modeOpt
        ? { method: 'session/set_config_option', configId: modeOpt.id, params: { sessionId, configId: modeOpt.id, value: wireMode } }
        : { method: 'session/set_mode', params: { sessionId, modeId: wireMode } }),
    })) ?? latestConfigOptions;
  }
  if (patch.effortLevel !== undefined && patch.effortLevel !== 'default') {
    const effortOpt = configOptions.find(
      (opt) => opt.category === 'thought_level' || opt.category === 'reasoning_effort' || opt.id === 'thought_level' || opt.id === 'reasoning_effort',
    );
    const configId = effortOpt?.id ?? 'thought_level';
    latestConfigOptions = (await runSingleConfigSyncCall({
      transport, method: 'session/set_config_option', setting: 'effort', requestedValue: patch.effortLevel,
      configId, params: { sessionId, configId, value: patch.effortLevel }, diagnostics, onDiagnostic,
    })) ?? latestConfigOptions;
  }
  if (patch.model !== undefined && patch.model.trim()) {
    const modelId = patch.model.trim();
    const modelOpt = configOptions.find((opt) => opt.category === 'model' || opt.id === 'model');
    latestConfigOptions = (await runSingleConfigSyncCall({
      transport, setting: 'model', requestedValue: modelId, diagnostics, onDiagnostic,
      ...(modelOpt
        ? { method: 'session/set_config_option', configId: modelOpt.id, params: { sessionId, configId: modelOpt.id, value: modelId } }
        : { method: 'session/set_model', params: { sessionId, modelId } }),
    })) ?? latestConfigOptions;
  }
  return { diagnostics, ...(latestConfigOptions ? { configOptions: latestConfigOptions } : {}) };
}
