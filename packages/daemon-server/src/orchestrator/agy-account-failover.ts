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
const QUOTA_RE = /usage[-_\s]?limit|quota|rate[-_\s]?limit(?:ed)?|\b429\b|resource[-_\s]?exhausted/i;
const AUTH_RE = /auth[-_\s]?required|authentication\s+required|-32000|invalid_grant|unauthorized/i;
const EXECUTOR_MODEL_ERR_RE = /unknown model key|failed to construct executor|agent executor error.*model not found/i;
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

export function classifyAgyAccountError(errorMessage: string): AgyAccountErrorClassification | null {
  const text = errorMessage.trim();
  if (!text) return null;
  if (VERIFICATION_RE.test(text)) return { kind: 'verification-required', verificationUrl: extractFirstHttpUrl(text) };
  if (QUOTA_RE.test(text)) return { kind: 'cooldown', cooldownMs: 15 * 60_000 };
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
  errorMessage: string,
  engineService: EngineService | undefined,
): boolean {
  if (pooled.harness !== 'agy' || !pooled.agyAccountId || !engineService) return false;
  if (!classifyAgyAccountError(errorMessage)) return false;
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
  errorMessage: string,
): boolean {
  if (!pool || !accountId) return false;
  const passive = pool.recordPassiveAccountError(accountId, errorMessage);
  if (passive.cooledDown) return true;
  const classified = classifyAgyAccountError(errorMessage);
  if (!classified) return false;
  markAgyAccountFailure(pool, accountId, classified, errorMessage);
  return true;
}

export function extractPseudoSuccessAgyError(replyText: string | undefined): string | null {
  if (!replyText) return null;
  const warningLines = replyText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('⚠'));
  for (let i = warningLines.length - 1; i >= 0; i -= 1) {
    const cleaned = warningLines[i]!.replace(/^⚠\s*/, '').trim();
    if (cleaned && classifyAgyAccountError(cleaned)) return cleaned;
  }
  return null;
}

export function extractStandalonePseudoSuccessAgyError(replyText: string | undefined): string | null {
  const trimmed = replyText?.trim() ?? '';
  if (!trimmed || !trimmed.startsWith('⚠')) return null;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || !lines.every((l) => l.startsWith('⚠'))) return null;
  return extractPseudoSuccessAgyError(trimmed);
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
  const errMsg = outcome.message ? `${outcome.code ?? ''} ${outcome.message}` : (outcome.summary ?? '');
  recordPassiveAgyAccountFailure(pool, pooled.agyAccountId, errMsg);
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

export async function tryExecuteAgyAccountFailover(
  ctx: AgyAccountFailoverContext,
  pooled: PooledScopeSession,
  errorMessage: string,
): Promise<boolean> {
  if (pooled.harness !== 'agy' || !pooled.agyAccountId || !ctx.engineService) return false;
  const classified = classifyAgyAccountError(errorMessage);
  if (!classified) return false;
  const pool = ctx.engineService.agyAccountPool;
  const current = pool.listAccounts().find((a) => a.id === pooled.agyAccountId);
  if (!current || current.status === 'ready') {
    recordPassiveAgyAccountFailure(pool, pooled.agyAccountId, errorMessage);
  }
  const excludeIds = buildNextAttemptSet(ctx.settled, pooled.agyAccountId);
  const next = pool.selectAccount({ excludeIds, modelId: pooled.modelOverride ?? undefined });
  if (!next) return false;
  await runAgyAccountFailoverTransition(ctx, pooled, next.id, excludeIds);
  return true;
}

export function tryScheduleAgyAccountFailover(
  ctx: AgyAccountFailoverContext,
  pooled: PooledScopeSession,
  errorMessage: string,
  onNotHandled: () => void,
): boolean {
  if (!canAttemptAgyAccountFailover(pooled, ctx.settled, errorMessage, ctx.engineService)) return false;
  void tryExecuteAgyAccountFailover(ctx, pooled, errorMessage).then((handled) => {
    if (!handled) onNotHandled();
  });
  return true;
}
