/**
 * Purpose: Antigravity account error classification and automatic multi-account session failover.
 * Context: Detects #3501 verification, quota/429, and auth errors on AGY turns and transitions to the next eligible pool account.
 * Exports/Usage: Export classifyAgyAccountError, canAttemptAgyAccountFailover, tryExecuteAgyAccountFailover, and turn meta helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../engines/engine-service.ts, and ./scope-turn-handler.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { ImageAttachment } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolvePreservedAgyModel } from '../engines/agy-model-preservation.ts';
import { isDeadAgyCatalogError } from '../engines/agy-dead-catalog-guard.ts';
import { parseAgyQuotaExhaustedError } from '../engines/agy-passive-quota.ts';
import type { EngineService } from '../engines/engine-service.ts';
import {
  clearPersistedScopeExternalSession, emitTurnErrorAndPersist, type ChatMessageAppender,
  type EnsureScopeSessionInput, type FailoverPromptAssembler, type PooledScopeSession,
  type StreamEmitter, type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import type { ActiveTurnTracker, TurnWaiter } from './turn-trajectory.ts';

export type AgyAccountErrorClassification =
  | { readonly kind: 'verification-required'; readonly verificationUrl: string | null }
  | { readonly kind: 'cooldown'; readonly cooldownMs: number };

export interface StructuredAgyAccountErrorInput {
  readonly message?: string;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly code?: string;
  readonly err?: unknown;
}

export type AgyAccountErrorInput = string | StructuredAgyAccountErrorInput;

export interface AgyFailoverTurnMeta {
  readonly promptText: string;
  readonly rawPromptText?: string;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly attachments?: readonly ImageAttachment[];
  readonly routeState?: TurnRouteAttemptState;
  readonly attemptedAccountIds: ReadonlySet<string>;
}

export interface AgyAccountFailoverContext {
  readonly store: DaemonSqliteStore;
  readonly engineService?: EngineService;
  readonly settled?: ActiveTurnTracker | null;
  readonly promptText?: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly routeState?: TurnRouteAttemptState;
  readonly handledErrorTurnIds?: Set<string>;
  readonly emitStreamEvent?: StreamEmitter;
  readonly appendChatMessage?: ChatMessageAppender;
  readonly failoverPromptAssembler?: FailoverPromptAssembler;
  readonly closeScopeSession: (scopeKey: string) => Promise<void>;
  readonly ensureScopeSession: (input: EnsureScopeSessionInput) => Promise<PooledScopeSession>;
  readonly startBackgroundTurn: (
    pooled: PooledScopeSession, text: string, handoffIds: string[], waiters: TurnWaiter[],
    attachments?: readonly ImageAttachment[], routeState?: TurnRouteAttemptState, attemptedAccountIds?: ReadonlySet<string>,
  ) => void;
  readonly failSettledTurn?: (settled: ActiveTurnTracker, summary: string) => void;
  readonly scheduleNextQueuedDrain?: (pooled: PooledScopeSession) => void;
}

const VERIFICATION_RE = /\(#3501\)|\b3501\b|verify your account|verification|validation_required|invalid_rapt|validation_url|accounts\.google\.com\/signin\/continue|subscription_required|not eligible for antigravity/i;
const TOS_DISABLED_RE = /this service has been disabled in this account for violation of terms of service|antigravity\.google\.com\/appeal/i;
const QUOTA_RE = /usage[-_\s]?limit|your\s+usage\s+limit\s+has\s+been\s+reached|quota|rate[-_\s]?limit(?:ed)?|\b429\b|resource[-_\s]?exhausted|ai\s+credits\s+balance(?:\s+is\s+too\s+low(?:\s+to\s+continue)?)?|insufficient\s+ai\s+credits|(?:your\s+organization(?:'s|s)?\s+)?prepaid\s+balance\s+is\s+insufficient|insufficient\s+prepaid\s+balance/i;
const AIPLATFORM_PREDICT_RE = /aiplatform\.endpoints\.predict/i;
const PERMISSION_DENIED_403_RE = /\b(?:http\s*)?403\b|permission[_\s-]*denied/i;
const API_KEY_ERR_RE = /\bAPI_KEY_[A-Z0-9_]*\b/i;
const POISONED_SESSION_RE = /mediaresolve:\s*request\s+inline\s+media\s+budget\s+exceeded/i;
const INVALID_ARGUMENT_RE = /\bINVALID_ARGUMENT\b/i;
const INVALID_REQUEST_EXCL_RE = /\binvalid_request(?:_error)?\b|\bcontext_length_exceeded\b/i;
const SESSION_NOT_FOUND_RE = /\b(?:http\s*)?404\b|session[\s_-]*not[\s_-]*found|agy_session_not_found/i;
const AUTH_RE = /auth[-_\s]?required|authentication\s+required|auth_rejected|unauthenticated|invalid_grant|unauthorized|invalid_client|access_denied/i;
const EXECUTOR_MODEL_ERR_RE = /unknown model key|failed to construct executor|agent executor error.*model not found/i;
const MCP_STARTUP_ERROR_RE =
  /(?:\bmcp(?:[_ -]?servers?)?\b[^.\n]{0,80}\b(?:start(?:up|ing)?|init(?:ializ(?:e|ing|ation))?|setup|config(?:uration)?|transport|spawn(?:ing|ed)?|exec(?:utable)?|handshake|connect(?:ion|ing)?|launch(?:ing)?|boot(?:ing)?|open(?:ing)?|load(?:ing)?|warm[\s-]?up|timeout|timed?\s*out|closed|crashed|exited|failed|error|enoent|eacces|unreachable|unavailable)\b|\b(?:start(?:up|ing)?|init(?:ializ(?:e|ing|ation))?|setup|config(?:ure|uration)?|spawn(?:ing|ed)?|launch(?:ing)?|connect(?:ing)?\s+to|load(?:ing)?|invalid|failed(?:\s+to)?)\b[^.\n]{0,80}\bmcp(?:[_ -]?servers?)?\b|\b(?:stdio|http|sse)\s+mcp\b|\bmcpServers\b)/i;
const STEP_PREFIX_RE = /^step-\d+\s*[:=-]?\s*/i;
const HANDOFF_HEADER_RE = /^\[AGY account failover:[^\]]+\]\n\n/;

const agyTurnMetaByTracker = new WeakMap<ActiveTurnTracker, AgyFailoverTurnMeta>();

export function recordAgyTurnMeta(tracker: ActiveTurnTracker, meta: AgyFailoverTurnMeta): void {
  agyTurnMetaByTracker.set(tracker, meta);
}

export function recordAgyTurnDispatchMeta(
  tracker: ActiveTurnTracker,
  promptText: string,
  attachments?: readonly ImageAttachment[],
  routeState?: TurnRouteAttemptState,
  attemptedAccountIds?: ReadonlySet<string>,
): void {
  agyTurnMetaByTracker.set(tracker, {
    promptText,
    ...(routeState ? { rawPromptText: routeState.rawPromptText, perceivedIntent: routeState.perceivedIntent, companionBrief: routeState.companionBrief, routeState } : {}),
    ...(attachments ? { attachments } : {}),
    attemptedAccountIds: attemptedAccountIds ?? new Set(),
  });
}

export function getAgyTurnMeta(tracker: ActiveTurnTracker | null | undefined): AgyFailoverTurnMeta | undefined {
  return tracker ? agyTurnMetaByTracker.get(tracker) : undefined;
}

function extractFirstHttpUrl(message: string): string | null {
  const match = /https?:\/\/[^\s"'<>]+/i.exec(message);
  return match ? match[0].replace(/[.,;!?)]+$/, '') || null : null;
}

function unwrapAgyNoticeText(raw: string): string {
  const withoutStep = raw.trim().replace(STEP_PREFIX_RE, '').trim();
  const warningLines = withoutStep
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('⚠'))
    .map((line) => line.replace(/^⚠\s*/, '').trim())
    .filter(Boolean);
  return warningLines.length > 0 ? warningLines.join('\n') : withoutStep;
}

function isAiplatform403Cooldown(text: string): boolean {
  if (!AIPLATFORM_PREDICT_RE.test(text) || API_KEY_ERR_RE.test(text) || VERIFICATION_RE.test(text)) return false;
  return PERMISSION_DENIED_403_RE.test(text);
}

function isTransientInvalidArgumentText(text: string): boolean {
  return INVALID_ARGUMENT_RE.test(text) && /\b400\b/.test(text) && !INVALID_REQUEST_EXCL_RE.test(text);
}

function collectRpcDataStrings(value: unknown, depth: number, seen: Set<unknown>, out: string[]): void {
  if (value === null || value === undefined || depth > 5) return;
  if (typeof value === 'string') {
    const trimmed = unwrapAgyNoticeText(value);
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectRpcDataStrings(item, depth + 1, seen, out);
    return;
  }
  if (value instanceof Error) {
    const msg = unwrapAgyNoticeText(value.message);
    if (msg && !out.includes(msg)) out.push(msg);
  }
  for (const val of Object.values(value as Record<string, unknown>)) {
    collectRpcDataStrings(val, depth + 1, seen, out);
  }
}

function parseNumericRpcCode(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

interface NormalizedAccountErrorInput {
  readonly text: string;
  readonly displayMessage: string;
  readonly code?: string;
  readonly rpcCode?: number;
  readonly rawErr?: unknown;
}

function normalizeAccountErrorInput(input: AgyAccountErrorInput): NormalizedAccountErrorInput {
  if (typeof input === 'string') {
    const text = unwrapAgyNoticeText(input);
    return { text, displayMessage: input };
  }
  const extraTexts: string[] = [];
  const seen = new Set<unknown>();
  const errObj = input.err && typeof input.err === 'object' ? (input.err as Record<string, unknown>) : undefined;
  const errMsg = input.err instanceof Error ? input.err.message : typeof errObj?.message === 'string' ? errObj.message : '';
  const msg = typeof input.message === 'string' && input.message.trim() ? input.message : errMsg;
  const code = typeof input.code === 'string' && input.code.trim()
    ? input.code.trim()
    : typeof errObj?.code === 'string' && errObj.code.trim()
      ? errObj.code.trim()
      : undefined;
  const rpcCode =
    parseNumericRpcCode(input.rpcCode) ??
    parseNumericRpcCode(errObj?.rpcCode) ??
    parseNumericRpcCode(errObj?.code) ??
    parseNumericRpcCode(input.code);
  if (input.rpcData !== undefined) collectRpcDataStrings(input.rpcData, 0, seen, extraTexts);
  if (errObj?.data !== undefined) collectRpcDataStrings(errObj.data, 0, seen, extraTexts);
  if (errObj?.cause !== undefined) collectRpcDataStrings(errObj.cause, 0, seen, extraTexts);
  const unwrappedMsg = unwrapAgyNoticeText(msg);
  const textParts = [code, unwrappedMsg, ...extraTexts].filter((v): v is string => Boolean(v && v.trim()));
  const text = [...new Set(textParts)].join('\n');
  const displayMessage = unwrappedMsg || extraTexts[0] || (rpcCode !== undefined ? `RPC ${rpcCode}` : code ?? '');
  return { text, displayMessage, code, rpcCode, rawErr: input.err ?? input };
}

function isStructuredMcpError(norm: NormalizedAccountErrorInput): boolean {
  if (norm.code === 'ACP_MCP_SETUP_FAILED' || norm.code === 'ACP_MCP_SERVERS_REFUSAL') return true;
  if ((norm.rpcCode === -32603 || norm.rpcCode === -32602) && /\bmcp(?:[_ -]?servers?)?\b|\b(?:stdio|http|sse)\s+mcp\b/i.test(norm.text)) {
    return true;
  }
  return MCP_STARTUP_ERROR_RE.test(norm.text);
}

export function isMcpStartupError(errorInput: AgyAccountErrorInput): boolean {
  return isStructuredMcpError(normalizeAccountErrorInput(errorInput));
}

export function isPoisonedAgySessionError(errorMessage: string): boolean {
  return POISONED_SESSION_RE.test(unwrapAgyNoticeText(errorMessage));
}

export function classifyAgyAccountError(errorInput: AgyAccountErrorInput): AgyAccountErrorClassification | null {
  const norm = normalizeAccountErrorInput(errorInput);
  const { text, rpcCode } = norm;
  if (isStructuredMcpError(norm)) return null;
  if (!text && rpcCode !== -32003) return null;
  if (VERIFICATION_RE.test(text)) return { kind: 'verification-required', verificationUrl: extractFirstHttpUrl(text) };
  if (TOS_DISABLED_RE.test(text)) return { kind: 'cooldown', cooldownMs: 6 * 60 * 60_000 };
  if (POISONED_SESSION_RE.test(text) || isTransientInvalidArgumentText(text) || API_KEY_ERR_RE.test(text) || SESSION_NOT_FOUND_RE.test(text)) {
    return null;
  }
  if (rpcCode === -32003 || QUOTA_RE.test(text) || isAiplatform403Cooldown(text)) {
    return { kind: 'cooldown', cooldownMs: 15 * 60_000 };
  }
  if (AUTH_RE.test(text) || EXECUTOR_MODEL_ERR_RE.test(text)) return { kind: 'cooldown', cooldownMs: 10 * 60_000 };
  return null;
}

function buildNextAttemptSet(settled: ActiveTurnTracker | null | undefined, failedAccountId: string): Set<string> {
  const next = new Set<string>(getAgyTurnMeta(settled)?.attemptedAccountIds ?? []);
  next.add(failedAccountId);
  return next;
}

export function canAttemptAgyAccountFailover(
  pooled: Pick<PooledScopeSession, 'harness' | 'agyAccountId' | 'modelOverride'>,
  settled: ActiveTurnTracker | null | undefined,
  errorInput: AgyAccountErrorInput,
  engineService: EngineService | undefined,
): boolean {
  if (pooled.harness !== 'agy' || !pooled.agyAccountId || !engineService) return false;
  if (!classifyAgyAccountError(errorInput)) return false;
  const excludeIds = buildNextAttemptSet(settled, pooled.agyAccountId);
  return engineService.agyAccountPool.selectAccount({
    excludeIds,
    modelId: pooled.modelOverride ?? undefined,
    peek: true,
  }) !== null;
}

function sanitizeAccountError(msg: string): string {
  return msg.replace(/1\/\/[A-Za-z0-9_.-]+/g, '[redacted-token]').replace(/ya29\.[A-Za-z0-9_.-]+/g, '[redacted-token]').slice(0, 500);
}

function markAgyAccountFailure(
  pool: EngineService['agyAccountPool'], accountId: string, classified: AgyAccountErrorClassification, errorMessage: string,
): void {
  const cleanErr = sanitizeAccountError(errorMessage);
  if (classified.kind === 'verification-required') {
    pool.markAccountVerificationRequired(accountId, classified.verificationUrl, cleanErr);
    return;
  }
  pool.markAccountCooldown(accountId, classified.cooldownMs, cleanErr);
}

export function recordPassiveAgyAccountFailure(
  pool: EngineService['agyAccountPool'] | undefined,
  accountId: string | null | undefined,
  errorInput: AgyAccountErrorInput,
): boolean {
  if (!pool || !accountId) return false;
  const norm = normalizeAccountErrorInput(errorInput);
  if (isStructuredMcpError(norm)) return false;
  const passive = pool.recordPassiveAccountError(accountId, norm.displayMessage);
  if (passive.cooledDown) return true;
  const classified = classifyAgyAccountError(errorInput);
  if (!classified) return false;
  markAgyAccountFailure(pool, accountId, classified, norm.displayMessage);
  return true;
}

export function extractPseudoSuccessAgyError(replyText: string | undefined): string | null {
  if (!replyText) return null;
  const cleanedText = replyText.trim().replace(STEP_PREFIX_RE, '').trim();
  const warningLines = cleanedText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('⚠'));
  for (let i = warningLines.length - 1; i >= 0; i -= 1) {
    const cleaned = warningLines[i]!.replace(/^⚠\s*/, '').trim();
    if (cleaned && classifyAgyAccountError(cleaned)) return cleaned;
  }
  return null;
}

export function extractStandalonePseudoSuccessAgyError(replyText: string | undefined): string | null {
  const trimmed = replyText?.trim().replace(STEP_PREFIX_RE, '').trim() ?? '';
  if (!trimmed || !trimmed.startsWith('⚠')) return null;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  if (lines.every((l) => l.startsWith('⚠'))) return extractPseudoSuccessAgyError(trimmed);
  const unwrapped = trimmed.replace(/^⚠\s*/, '').trim();
  if (trimmed.length <= 450 && (TOS_DISABLED_RE.test(trimmed) || classifyAgyAccountError(unwrapped))) {
    return unwrapped;
  }
  return null;
}

export function recordPassiveAgySettledOutcome(
  pool: EngineService['agyAccountPool'] | undefined,
  pooled: Pick<PooledScopeSession, 'harness' | 'agyAccountId'>,
  outcome: { kind: string; summary?: string; code?: string; message?: string; replyText?: string },
): void {
  if (pooled.harness !== 'agy') return;
  if (outcome.kind === 'completed') {
    const pseudoErr = extractPseudoSuccessAgyError(outcome.replyText);
    if (pseudoErr) recordPassiveAgyAccountFailure(pool, pooled.agyAccountId, pseudoErr);
    return;
  }
  if (outcome.kind !== 'error') return;
  if (outcome.summary?.startsWith('[PROMPT_DISPATCH_FAILED]')) return;
  recordPassiveAgyAccountFailure(pool, pooled.agyAccountId, {
    message: outcome.message ?? outcome.summary ?? '',
    ...(outcome.code ? { code: outcome.code } : {}),
  });
}

function buildAgyFailoverPrompt(opts: {
  pooled: PooledScopeSession; fromAccountId: string; toAccountId: string;
  meta?: AgyFailoverTurnMeta; explicitPrompt?: string; failoverPromptAssembler?: FailoverPromptAssembler;
}): string {
  if (opts.failoverPromptAssembler && opts.meta?.rawPromptText) {
    return opts.failoverPromptAssembler({
      conversationId: opts.pooled.conversationId, threadId: opts.pooled.threadId, partnerId: opts.pooled.partnerId,
      harness: 'agy', userText: opts.meta.rawPromptText, perceivedIntent: opts.meta.perceivedIntent, companionBrief: opts.meta.companionBrief,
    });
  }
  const baseText = opts.meta?.rawPromptText ?? opts.meta?.promptText ?? opts.explicitPrompt ?? '';
  const cleanBody = baseText.replace(HANDOFF_HEADER_RE, '');
  return `[AGY account failover: ${opts.fromAccountId} -> ${opts.toAccountId}; continuing in fresh session.]\n\n${cleanBody}`;
}

function handleAgyFailoverError(ctx: AgyAccountFailoverContext, pooled: PooledScopeSession, settled: ActiveTurnTracker | null, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (ctx.emitStreamEvent && ctx.appendChatMessage) {
    emitTurnErrorAndPersist({
      emitStreamEvent: ctx.emitStreamEvent, appendChatMessage: ctx.appendChatMessage, target: pooled,
      turnId: settled?.turnId, code: 'AGY_ACCOUNT_FAILOVER_FAILED', message: msg, handledErrorTurnIds: ctx.handledErrorTurnIds,
    });
  }
  if (settled) ctx.failSettledTurn?.(settled, `[AGY_ACCOUNT_FAILOVER_FAILED] ${msg}`);
  ctx.scheduleNextQueuedDrain?.(pooled);
}

async function runAgyAccountFailoverTransition(
  ctx: AgyAccountFailoverContext, pooled: PooledScopeSession, nextAccountId: string, excludeIds: ReadonlySet<string>,
): Promise<void> {
  const settled = ctx.settled ?? null;
  const meta = getAgyTurnMeta(settled);
  const attachments = ctx.attachments ?? meta?.attachments;
  const routeState = ctx.routeState ?? meta?.routeState;
  try {
    await ctx.closeScopeSession(pooled.scopeKey);
    clearPersistedScopeExternalSession(ctx.store, pooled.conversationId, pooled.partnerId, 'agy', pooled.threadId);
    const nextPrompt = buildAgyFailoverPrompt({
      pooled, fromAccountId: pooled.agyAccountId!, toAccountId: nextAccountId,
      meta, explicitPrompt: ctx.promptText, failoverPromptAssembler: ctx.failoverPromptAssembler,
    });
    const convConfig = resolveScopedRuntimeConfig(ctx.store, pooled.conversationId, pooled.threadId);
    const preserved = resolvePreservedAgyModel({
      requestedModelId: convConfig?.modelOverride ?? pooled.modelOverride,
      previousModelId: pooled.modelOverride,
      catalogModels: ctx.engineService?.getCachedModelsCatalog?.().models,
      disabledModelIds: ctx.engineService?.configStore?.getConfig?.().agyDisabledModelIds,
    });
    const nextPooled = await ctx.ensureScopeSession({
      conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId,
      harness: 'agy', cwd: pooled.cwd, forceFresh: true, preserveActiveRoute: true, preferredAgyAccountId: nextAccountId,
      ...(preserved.effectiveModelId ? { previousModelId: preserved.effectiveModelId, launchOverride: { modelOverride: preserved.effectiveModelId } } : {}),
    });
    ctx.startBackgroundTurn(
      nextPooled, nextPrompt, [...(settled?.handoffIds ?? [])], [...(settled?.waiters ?? [])],
      attachments, routeState, excludeIds,
    );
  } catch (err) {
    handleAgyFailoverError(ctx, pooled, settled, err);
  }
}

function isQuotaFailoverError(errorInput: AgyAccountErrorInput): boolean {
  const norm = normalizeAccountErrorInput(errorInput);
  if (norm.rpcCode === -32003) return true;
  if (parseAgyQuotaExhaustedError(norm.text).exhausted) return true;
  return QUOTA_RE.test(norm.text);
}

function isDeadCatalogFailoverError(errorInput: AgyAccountErrorInput): boolean {
  const norm = normalizeAccountErrorInput(errorInput);
  return isDeadAgyCatalogError(norm.rawErr ?? norm.text) || isDeadAgyCatalogError(norm.text);
}

async function disposeDeadCatalogRuntimeIfNeeded(
  ctx: AgyAccountFailoverContext,
  pooled: PooledScopeSession,
  errorInput: AgyAccountErrorInput,
): Promise<void> {
  if (pooled.harness !== 'agy' || !isDeadCatalogFailoverError(errorInput)) return;
  const norm = normalizeAccountErrorInput(errorInput);
  await Promise.allSettled([
    ctx.closeScopeSession(pooled.scopeKey),
    ctx.engineService?.handleDeadAgyCatalogRuntime?.(norm.rawErr ?? norm.text),
  ]);
}

function triggerBestEffortQuotaRefresh(engineService: EngineService | undefined, accountId: string): void {
  const refresh = engineService?.refreshAgyAccountUsage;
  if (typeof refresh !== 'function') return;
  try {
    void Promise.resolve(
      refresh.call(engineService, accountId, { force: true, skipTierProbeIfKnown: true }),
    ).catch(() => {
      // Best-effort non-blocking quota refresh must never fail failover or throw unhandled rejections.
    });
  } catch {
    // Guard synchronous throws from partial/mocked EngineService instances.
  }
}

export async function tryExecuteAgyAccountFailover(
  ctx: AgyAccountFailoverContext,
  pooled: PooledScopeSession,
  errorInput: AgyAccountErrorInput,
): Promise<boolean> {
  if (pooled.harness !== 'agy') return false;
  if (!pooled.agyAccountId || !ctx.engineService) {
    await disposeDeadCatalogRuntimeIfNeeded(ctx, pooled, errorInput);
    return false;
  }
  const classified = classifyAgyAccountError(errorInput);
  if (!classified) {
    await disposeDeadCatalogRuntimeIfNeeded(ctx, pooled, errorInput);
    return false;
  }
  const pool = ctx.engineService.agyAccountPool;
  const current = pool.listAccounts().find((a) => a.id === pooled.agyAccountId);
  if (!current || current.status === 'ready') {
    recordPassiveAgyAccountFailure(pool, pooled.agyAccountId, errorInput);
  }
  const excludeIds = buildNextAttemptSet(ctx.settled, pooled.agyAccountId);
  const next = pool.selectAccount({ excludeIds, modelId: pooled.modelOverride ?? undefined });
  if (!next) {
    await disposeDeadCatalogRuntimeIfNeeded(ctx, pooled, errorInput);
    return false;
  }
  if (isQuotaFailoverError(errorInput)) {
    triggerBestEffortQuotaRefresh(ctx.engineService, pooled.agyAccountId);
  }
  if (isDeadCatalogFailoverError(errorInput)) {
    const norm = normalizeAccountErrorInput(errorInput);
    void ctx.engineService.handleDeadAgyCatalogRuntime?.(norm.rawErr ?? norm.text);
  }
  await runAgyAccountFailoverTransition(ctx, pooled, next.id, excludeIds);
  return true;
}

export function tryScheduleAgyAccountFailover(
  ctx: AgyAccountFailoverContext,
  pooled: PooledScopeSession,
  errorInput: AgyAccountErrorInput,
  onNotHandled: () => void,
): boolean {
  if (!canAttemptAgyAccountFailover(pooled, ctx.settled, errorInput, ctx.engineService)) {
    void disposeDeadCatalogRuntimeIfNeeded(ctx, pooled, errorInput);
    return false;
  }
  void tryExecuteAgyAccountFailover(ctx, pooled, errorInput).then((handled) => {
    if (!handled) onNotHandled();
  });
  return true;
}
