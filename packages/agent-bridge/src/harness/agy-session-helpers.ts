/**
 * Purpose: Pure helper utilities for AGY ACP event normalization, configOptions parsing, and session config sync.
 * Context: Keeps AgyHarnessAdapter compact while handling ACP tool payloads, auth-error detection, and Phase 6B config RPCs.
 * Exports/Usage: Export ToolNotificationNormalizer, AcpConfigOption, buildAgySpawnSpec, defaultNormalizeToolFrame, syncAgySessionConfig, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, and ./acp-stdio-transport.ts.
 */
import type {
  ImageAttachment,
  NormalizedToolCall,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PermissionPolicy,
  RuntimeMcpBinding,
  SessionPermissionMode,
  SessionRuntimeConfigPatch,
  SteerFallbackReason,
  TurnUsageMetrics,
} from '../contracts.ts';
import {
  AgyToolEventNormalizer,
  McpToolResultBucket,
  type RawAcpToolFrame,
} from '../gateway/index.ts';
import {
  AcpRpcError,
  buildAgyAcpSpawnArgs,
  type AcpSpawnSpec,
  type AcpTransport,
} from './acp-stdio-transport.ts';
import {
  AGY_COMPACTION_RECOVERY_HINT,
  buildAgyPromptEnvelope,
  calibrateAgyContextWindow,
  normalizeAgyPromptEnvelopeOrder,
  parseAgyAutoCompactOverride,
  resolveAgyDefaultAutoCompactEnv,
  runAgySessionConfigSync,
  type AgyConfigDiagnostic,
  type AgyConfigSyncOutcome,
} from './agy-compaction-budget.ts';
import { toNormalizedPlanTurnEvent } from './agy-acp-capabilities.ts';
import {
  applyAntigravityInlineMediaCap,
  isNativeSlashCommand,
} from './agy-media-and-diagnostics.ts';
import { stripAgySystemMessages } from './agy-system-message-filter.ts';

export interface AgySpawnSpecOptions {
  agyCommand?: string;
  extraArgs?: string[];
}

export type ToolNotificationNormalizer = (
  frame: Record<string, unknown>,
  allowedServerNames: readonly string[],
) => NormalizedToolCall | undefined;

export type AcpMcpServerEntry =
  | { type: 'http'; name: string; url: string; headers?: Record<string, string> }
  | { type: 'stdio'; name: string; command: string; args?: string[]; env?: Record<string, string>; cwd?: string };

export {
  AGY_COMPACTION_RECOVERY_HINT,
  buildAgyPromptEnvelope,
  calibrateAgyContextWindow,
  normalizeAgyPromptEnvelopeOrder,
  parseAgyAutoCompactOverride,
  resolveAgyDefaultAutoCompactEnv,
  type AgyConfigDiagnostic,
  type AgyConfigSyncOutcome,
};

export interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type DistributiveEventPayload = DistributiveOmit<
  NormalizedTurnEvent,
  'seq' | 'sessionId' | 'partnerId' | 'timestamp' | 'isReplay'
>;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickNonNegInt(src: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.floor(val);
  }
  return undefined;
}

function buildUsageMetrics(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  cacheReadInputTokens: number | undefined,
  cacheCreationInputTokens: number | undefined,
  explicitTotal: number | undefined,
  rawContextWindow: number | undefined,
  options?: { readonly modelId?: string; readonly autoCompactOverride?: string | number; readonly env?: Readonly<Record<string, string | undefined>> },
): TurnUsageMetrics | undefined {
  const out: TurnUsageMetrics = {};
  let contextSum = 0;
  let hasContext = false;
  if (inputTokens !== undefined) { out.inputTokens = inputTokens; contextSum += inputTokens; hasContext = true; }
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadInputTokens !== undefined) { out.cacheReadInputTokens = cacheReadInputTokens; contextSum += cacheReadInputTokens; hasContext = true; }
  if (cacheCreationInputTokens !== undefined) { out.cacheCreationInputTokens = cacheCreationInputTokens; contextSum += cacheCreationInputTokens; hasContext = true; }
  const totalContextTokens = explicitTotal ?? (hasContext ? contextSum : undefined);
  if (totalContextTokens !== undefined) out.totalContextTokens = totalContextTokens;
  const contextWindow =
    rawContextWindow !== undefined || options?.modelId !== undefined
      ? calibrateAgyContextWindow({ contextWindow: rawContextWindow, ...options })
      : undefined;
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseUsageContainer(
  src: Record<string, unknown> | undefined,
  options?: { readonly modelId?: string; readonly autoCompactOverride?: string | number; readonly env?: Readonly<Record<string, string | undefined>> },
): TurnUsageMetrics | undefined {
  if (!src) return undefined;
  return buildUsageMetrics(
    pickNonNegInt(src, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']),
    pickNonNegInt(src, ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']),
    pickNonNegInt(src, ['cacheReadInputTokens', 'cache_read_input_tokens', 'cacheReadTokens', 'cache_read_tokens']),
    pickNonNegInt(src, ['cacheCreationInputTokens', 'cache_creation_input_tokens', 'cacheCreationTokens', 'cache_creation_tokens']),
    pickNonNegInt(src, ['totalContextTokens', 'total_context_tokens']),
    pickNonNegInt(src, ['contextWindow', 'context_window', 'maxContextTokens', 'max_context_tokens', 'modelContextWindow', 'model_context_window']),
    options,
  );
}

export function extractRawAcpContextWindow(raw: unknown): number | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  for (const container of [asRecord(obj.usage), asRecord(obj.tokenUsage), asRecord(obj.metrics), obj]) {
    if (!container) continue;
    const val = pickNonNegInt(container, ['contextWindow', 'context_window', 'maxContextTokens', 'max_context_tokens', 'modelContextWindow', 'model_context_window']);
    if (val && val > 0) return val;
  }
  return undefined;
}

export function extractAcpTurnUsage(
  raw: unknown,
  options?: { readonly modelId?: string; readonly autoCompactOverride?: string | number; readonly env?: Readonly<Record<string, string | undefined>> },
): TurnUsageMetrics | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  return (
    parseUsageContainer(asRecord(obj.usage), options) ??
    parseUsageContainer(asRecord(obj.tokenUsage), options) ??
    parseUsageContainer(asRecord(obj.metrics), options) ??
    parseUsageContainer(obj, options)
  );
}

export function isAuthRequiredRpcError(err: unknown): boolean {
  if (err instanceof AcpRpcError && err.code === -32000) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /authentication required/i.test(message);
}

export function extractChunkText(update: Record<string, unknown>): string {
  if (typeof update.text === 'string') return update.text;
  if (typeof update.delta === 'string') return update.delta;
  const contentObj = asRecord(update.content);
  if (contentObj && typeof contentObj.text === 'string') return contentObj.text;
  if (Array.isArray(update.content)) {
    return update.content
      .map((item) => {
        const block = asRecord(item);
        return block && typeof block.text === 'string' ? block.text : '';
      })
      .join('');
  }
  for (const [key, val] of Object.entries(update)) {
    if (!/^step-\d+$/i.test(key)) continue;
    if (typeof val === 'string') return val;
    const nested = asRecord(val);
    if (nested) {
      const inner = extractChunkText(nested);
      if (inner) return inner;
    }
  }
  return '';
}

export function createSessionToolNormalizer(
  allowedServerNames: readonly string[],
  resultBucket?: McpToolResultBucket,
): ToolNotificationNormalizer {
  const normalizer = new AgyToolEventNormalizer({ allowedServerNames, resultBucket });
  return (frame) => {
    const toolCallId =
      typeof frame.toolCallId === 'string'
        ? frame.toolCallId
        : typeof frame.id === 'string'
          ? frame.id
          : undefined;
    if (!toolCallId) return undefined;
    const rawName =
      typeof frame.name === 'string'
        ? frame.name
        : typeof frame.toolName === 'string'
          ? frame.toolName
          : undefined;
    return normalizer.normalize({
      ...(frame as unknown as RawAcpToolFrame),
      toolCallId,
      ...(rawName !== undefined ? { name: rawName } : {}),
    });
  };
}

export const defaultNormalizeToolFrame: ToolNotificationNormalizer = (frame, allowedServerNames) =>
  createSessionToolNormalizer(allowedServerNames)(frame, allowedServerNames);

export function serializeAcpMcpServers(bindings: readonly RuntimeMcpBinding[]): AcpMcpServerEntry[] {
  return bindings.map((binding) => {
    const spec = binding.effectiveSpec;
    if (spec.type === 'http') {
      return {
        type: 'http',
        name: binding.name,
        url: spec.url,
        ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
      };
    }
    return {
      type: 'stdio',
      name: binding.name,
      command: spec.command,
      ...(spec.args !== undefined ? { args: spec.args } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
    };
  });
}

const PLAN_UPDATES = new Set<unknown>(['plan', 'plan_update', 'plan_removed']);

export function toReplayPayload(
  update: Record<string, unknown>,
  allowedServerNames: readonly string[],
  normalizeToolFrame: ToolNotificationNormalizer,
): DistributiveEventPayload | undefined {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : update.type;
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const rawDelta = extractChunkText(update);
    const delta = kind === 'agent_message_chunk' ? stripAgySystemMessages(rawDelta) : rawDelta;
    if (!delta) return undefined;
    return { kind: kind === 'agent_message_chunk' ? 'text_delta' : 'thinking_delta', delta } as DistributiveEventPayload;
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const call = normalizeToolFrame(update, allowedServerNames);
    return call ? ({ kind, call } as DistributiveEventPayload) : undefined;
  }
  if (PLAN_UPDATES.has(kind)) {
    return toNormalizedPlanTurnEvent(update);
  }
  return undefined;
}

export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const parsed: AcpConfigOption[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    const id = typeof obj?.id === 'string' ? obj.id.trim() : '';
    if (!id) continue;
    const category = typeof obj?.category === 'string' ? obj.category.trim() : '';
    const rawVal = typeof obj?.currentValue === 'string' ? obj.currentValue : typeof obj?.value === 'string' ? obj.value : '';
    const currentValue = rawVal.trim();
    parsed.push({ id, ...(category ? { category } : {}), ...(currentValue ? { currentValue } : {}) });
  }
  return parsed;
}

export function resolveAgyPermissionMode(
  request: OpenPartnerSessionRequest,
): SessionPermissionMode | undefined {
  return request.permissionMode ?? request.artifact.manifest?.defaultPermissionMode;
}

export function resolveAgyPermissionPolicy(
  request: OpenPartnerSessionRequest,
  defaultPolicy?: PermissionPolicy,
): PermissionPolicy {
  const mode = resolveAgyPermissionMode(request);
  if (mode === 'bypass') return 'auto-allow';
  if (mode !== undefined) return 'ask';
  return request.permissionPolicy ?? defaultPolicy ?? 'ask';
}

export function mapPermissionModeToAgyWire(mode: SessionPermissionMode | 'plan'): 'default' | 'auto' | 'plan' {
  if (mode === 'plan') return 'plan';
  if (mode === 'auto') return 'auto';
  return 'default';
}

export interface BuildAcpPromptBlocksOptions {
  readonly contextBlocks?: readonly string[];
  readonly trailingBlocks?: readonly string[];
  readonly escapeContextSlashes?: boolean;
  readonly escapeLeadingSlash?: boolean;
}

export function escapeAgyContextSlashCommands(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (!isNativeSlashCommand(trimmed)) return line;
      const leadingLen = line.length - trimmed.length;
      return `${line.slice(0, leadingLen)}/\u200b${trimmed.slice(1)}`;
    })
    .join('\n');
}

function ensureParagraphBreak(prevText: string, nextText: string): string {
  if (prevText.endsWith('\n\n') || nextText.startsWith('\n\n')) return prevText;
  if (prevText.endsWith('\n') || nextText.startsWith('\n')) return `${prevText}\n`;
  return `${prevText}\n\n`;
}

export function ensureAcpTextBlockSeparation(
  blocks: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const out = blocks.map((block) => ({ ...block }));
  let prevTextIdx = -1;
  for (let i = 0; i < out.length; i += 1) {
    const curr = out[i]!;
    if (curr.type !== 'text' || typeof curr.text !== 'string') continue;
    if (prevTextIdx >= 0) {
      const prev = out[prevTextIdx]!;
      if (typeof prev.text === 'string') {
        prev.text = ensureParagraphBreak(prev.text, curr.text);
      }
    }
    prevTextIdx = i;
  }
  return out;
}

export function buildAcpPromptBlocks(
  textOrBlocks: string | readonly string[],
  attachments: readonly ImageAttachment[] = [],
  options?: BuildAcpPromptBlocksOptions,
): Array<Record<string, unknown>> {
  const escapeContext = options?.escapeContextSlashes !== false;
  const rawContexts = options?.contextBlocks ?? [];
  const rawMain = Array.isArray(textOrBlocks) ? [...textOrBlocks] : [textOrBlocks];
  const blocks: Array<Record<string, unknown>> = [];
  for (const ctx of rawContexts) {
    if (!ctx) continue;
    blocks.push({ type: 'text', text: escapeContext ? escapeAgyContextSlashCommands(ctx) : ctx });
  }
  for (let i = 0; i < rawMain.length; i += 1) {
    const item = rawMain[i]!;
    const isContextSlot = i < rawMain.length - 1;
    const shouldEscape = options?.escapeLeadingSlash === true || (escapeContext && isContextSlot);
    blocks.push({ type: 'text', text: shouldEscape ? escapeAgyContextSlashCommands(item) : item });
  }
  for (const trailing of options?.trailingBlocks ?? []) {
    if (!trailing) continue;
    blocks.push({ type: 'text', text: escapeContext ? escapeAgyContextSlashCommands(trailing) : trailing });
  }
  const { imageBlocks, overflowNotices } = applyAntigravityInlineMediaCap(attachments);
  if (overflowNotices.length > 0) {
    blocks.push({ type: 'text', text: overflowNotices.join('\n') });
  }
  const separated = ensureAcpTextBlockSeparation(blocks);
  return [...separated, ...imageBlocks];
}

function pickAgyModel(request: OpenPartnerSessionRequest): string | undefined {
  const raw = request.modelOverride ?? request.artifact.harnessModel ?? request.artifact.manifest?.defaultModel;
  return raw?.trim() || undefined;
}

export function buildAgySpawnEnv(
  request: OpenPartnerSessionRequest,
  geminiDir?: string,
): Record<string, string> | undefined {
  const env: Record<string, string> = { ...request.env, ...request.extraEnv };
  const defaultCompact = resolveAgyDefaultAutoCompactEnv(pickAgyModel(request));
  env.AGY_CLI_AUTO_COMPACT_OVERRIDE ??= process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? defaultCompact;
  env.AGY_CLI_DISABLE_AUTO_UPDATE ??= process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? 'true';
  if (geminiDir?.trim()) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}

export function buildAgySpawnSpec(
  request: OpenPartnerSessionRequest,
  options: AgySpawnSpecOptions,
): AcpSpawnSpec {
  const { artifact } = request;
  const useDefaultAgent = Boolean(request.useDefaultAgent || request.sessionMode === 'main-agent' || artifact.useDefaultAgent);
  const permissionMode = resolveAgyPermissionMode(request);
  return {
    command: request.binaryPathOverride?.trim() || options.agyCommand || 'agy',
    args: buildAgyAcpSpawnArgs(artifact.partnerId, {
      model: pickAgyModel(request),
      geminiDir: request.geminiDir,
      appDataDir: request.appDataDir?.trim() || undefined,
      useDefaultAgent,
      sessionMode: request.sessionMode,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      addDirs: artifact.addDirs,
      extraArgs: options.extraArgs,
    }),
    cwd: request.cwd,
    env: buildAgySpawnEnv(request, request.geminiDir),
  };
}

export function syncAgySessionConfig(input: {
  transport: AcpTransport;
  sessionId: string;
  configOptions: readonly AcpConfigOption[];
  patch: SessionRuntimeConfigPatch;
  onDiagnostic?: (diag: AgyConfigDiagnostic) => void;
}): Promise<AgyConfigSyncOutcome> {
  return runAgySessionConfigSync(input);
}

interface ConcurrentAcpSteerInput {
  transport: AcpTransport;
  externalSessionId: string;
  turnId: string;
  text: string;
  attachments?: readonly ImageAttachment[];
  canSubmit?: () => boolean;
  onStart: () => void;
  onSuccess: (res: Record<string, unknown> | undefined) => void;
  onImmediateFailure: () => void;
  onAsyncFailure: (err: unknown) => void;
  emitSteer: (outcome: 'injected' | 'fallback_queued', reason?: SteerFallbackReason) => void;
}

export async function dispatchConcurrentAcpSteer(input: ConcurrentAcpSteerInput): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
  let prompt: Array<Record<string, unknown>>;
  try {
    prompt = buildAcpPromptBlocks(input.text, input.attachments);
  } catch {
    input.emitSteer('fallback_queued', 'STEER_UNSUPPORTED');
    return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
  }
  if (input.canSubmit && !input.canSubmit()) {
    input.emitSteer('fallback_queued', 'INPUT_BOUNDARY_BUSY');
    return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
  }
  input.onStart();
  let immediateSettled = false;
  let immediateError: unknown;
  let steerPromise: Promise<Record<string, unknown>>;
  try {
    steerPromise = input.transport.request<Record<string, unknown>>('session/prompt', {
      sessionId: input.externalSessionId,
      prompt,
    });
  } catch {
    input.onImmediateFailure();
    input.emitSteer('fallback_queued', 'STEER_UNSUPPORTED');
    return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
  }
  void steerPromise.then(
    (res) => { immediateSettled = true; input.onSuccess(res); },
    (err) => {
      if (!immediateSettled) {
        immediateError = err;
        input.onImmediateFailure();
        return;
      }
      input.onAsyncFailure(err);
    },
  );
  await Promise.resolve();
  immediateSettled = true;
  if (immediateError !== undefined) {
    input.emitSteer('fallback_queued', 'STEER_UNSUPPORTED');
    return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
  }
  input.emitSteer('injected');
  return { outcome: 'injected' };
}
