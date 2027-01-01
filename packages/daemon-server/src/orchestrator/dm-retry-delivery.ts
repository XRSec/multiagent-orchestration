/**
 * Purpose: Pre-open failure classification, queue-acceptance tracking, and bounded clientMsgId retry coordination.
 * Context: Enables safe Web Retry after broadcast on confirmed pre-open rejection and protects Smart Route fallback claims.
 * Exports/Usage: Export ClientMessageRetryCoordinator, dispatchToScopeWithTracking, and pre-open/acceptance helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:crypto, @multiagent/agent-bridge, and ../contracts.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import { createHash } from 'node:crypto';
import type { PartnerDeliveryTarget, PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type { DelegationReceipt, HarnessId, ImageAttachment } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type { ConversationMemberRecord, ConversationRecord, PostConversationMessageInputSchema } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { DispatchScopeInput, FailoverPromptAssembler, PooledScopeSession, TurnRouteAttemptState } from './scope-turn-handler.ts';
import type { TurnWaiter } from './turn-trajectory.ts';

type ParsedPostMessageInput = ReturnType<typeof PostConversationMessageInputSchema.parse>;

const DEFAULT_RETRY_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_RETRY_ENTRIES = 256;

const confirmedPreOpenFailures = new WeakSet<object>();
const locallyAcceptedErrors = new WeakSet<object>();

export function markConfirmedPreOpenFailure(err: unknown): void {
  if (typeof err === 'object' && err !== null && !locallyAcceptedErrors.has(err)) {
    confirmedPreOpenFailures.add(err);
  }
}

export function isConfirmedPreOpenFailure(err: unknown): boolean {
  return typeof err === 'object' && err !== null && !locallyAcceptedErrors.has(err) && confirmedPreOpenFailures.has(err);
}

export function markDispatchLocallyAccepted(err: unknown): void {
  if (typeof err === 'object' && err !== null) {
    confirmedPreOpenFailures.delete(err);
    locallyAcceptedErrors.add(err);
  }
}

export function isDispatchLocallyAccepted(err: unknown): boolean {
  return typeof err === 'object' && err !== null && locallyAcceptedErrors.has(err);
}

export function runSerializedScopeTask<T>(
  tails: Map<string, Promise<void>>,
  scopeKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = tails.get(scopeKey) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(scopeKey, tail);
  void tail.finally(() => {
    if (tails.get(scopeKey) === tail) tails.delete(scopeKey);
  });
  return run;
}

function trackSteeredHandoff(pooled: PooledScopeSession, receipt: DelegationReceipt, handoffId?: string) {
  if (handoffId && receipt.wakeKind === 'steered' && pooled.activeTurn) pooled.activeTurn.handoffIds.push(handoffId);
}

export async function dispatchToScopeWithTracking(deps: {
  readonly orchestration: PartnerOrchestrationHub;
  readonly pooled: PooledScopeSession;
  readonly input: DispatchScopeInput;
  readonly routeState: TurnRouteAttemptState | undefined;
  readonly createDeliveryTarget: (
    pooled: PooledScopeSession, handoffId?: string, waiter?: TurnWaiter, routeState?: TurnRouteAttemptState,
  ) => PartnerDeliveryTarget;
  readonly recordQueuedMeta: (
    msgId: string, handoffId?: string, waiter?: TurnWaiter, routeState?: TurnRouteAttemptState,
  ) => void;
}): Promise<DelegationReceipt> {
  const { orchestration, pooled, input, routeState } = deps;
  const beforeQueueIds = new Set(orchestration.getQueueStatus(pooled.scopeKey).items.map((i) => i.messageId));
  let targetAccepted = false;
  const baseTarget = deps.createDeliveryTarget(pooled, input.handoffId, undefined, routeState);
  const trackedTarget: PartnerDeliveryTarget = {
    isBusy: baseTarget.isBusy,
    resumeWithPrompt: async (text, attachments) => {
      targetAccepted = true;
      return baseTarget.resumeWithPrompt(text, attachments);
    },
    steerActiveTurn: async (text, attachments) => {
      const res = await baseTarget.steerActiveTurn(text, attachments);
      if (res.outcome === 'injected') targetAccepted = true;
      return res;
    },
    requestSafeStop: baseTarget.requestSafeStop,
  };
  try {
    const receipt = await orchestration.sendMessage({
      provenance: input.provenance, recipientId: pooled.scopeKey, text: input.promptText, attachments: input.attachments,
      deliveryMode: input.deliveryMode, target: trackedTarget,
      targetIsLead: input.targetIsLead, ...(input.messageId ? { messageId: input.messageId } : {}),
    });
    if (receipt.wakeKind === 'queued' && receipt.queuedMessageId) {
      deps.recordQueuedMeta(receipt.queuedMessageId, input.handoffId, undefined, routeState);
    } else trackSteeredHandoff(pooled, receipt, input.handoffId);
    return receipt;
  } catch (err) {
    const afterItems = orchestration.getQueueStatus(pooled.scopeKey).items;
    const addedItem = afterItems.find((i) => !beforeQueueIds.has(i.messageId));
    if (addedItem) deps.recordQueuedMeta(addedItem.messageId, input.handoffId, undefined, routeState);
    if (targetAccepted || addedItem) markDispatchLocallyAccepted(err);
    throw err;
  }
}

export interface FailoverPromptWithMetaResult {
  readonly prompt: string;
  readonly epochId?: string;
  readonly handoffClaimToken?: string;
}

export interface FailoverHandoffHooks {
  readonly assemblePromptWithMeta: (opts: {
    conversationId: string; threadId?: string | null; partnerId: string; harness?: HarnessId;
    userText: string; perceivedIntent?: string; companionBrief?: CompanionBriefResult | null; deferHandoffCommit?: boolean;
  }) => { prompt: string; epochId: string; handoffClaimToken?: string };
  readonly commitClaim: (epochId: string, claimToken?: string) => boolean;
  readonly releaseClaim: (epochId: string, claimToken: string) => boolean;
}

export async function ensureScopeSessionWithPreOpenMark<TOpenArgs extends unknown[], THandle, TResult>(
  openHandle: (...args: TOpenArgs) => Promise<THandle>,
  runEnsure: (trackedOpenHandle: (...args: TOpenArgs) => Promise<THandle>) => Promise<TResult>,
): Promise<TResult> {
  let handleOpened = false;
  try {
    return await runEnsure(async (...args: TOpenArgs) => {
      const handle = await openHandle(...args);
      handleOpened = true;
      return handle;
    });
  } catch (err) {
    if (!handleOpened) markConfirmedPreOpenFailure(err);
    throw err;
  }
}

export function resolveFailoverPromptMeta(input: {
  readonly prevHarness: HarnessId;
  readonly nextHarness: HarnessId;
  readonly pooled: PooledScopeSession;
  readonly state: TurnRouteAttemptState;
  readonly failoverPromptAssembler?: FailoverPromptAssembler;
  readonly failoverHandoff?: FailoverHandoffHooks;
}): FailoverPromptWithMetaResult {
  if (input.nextHarness === input.prevHarness) return { prompt: input.state.outboundText };
  const promptArgs = {
    conversationId: input.pooled.conversationId, threadId: input.pooled.threadId, partnerId: input.pooled.partnerId,
    harness: input.nextHarness, userText: input.state.rawPromptText,
    perceivedIntent: input.state.perceivedIntent, companionBrief: input.state.companionBrief,
  };
  if (input.failoverHandoff) {
    return input.failoverHandoff.assemblePromptWithMeta({ ...promptArgs, deferHandoffCommit: true });
  }
  if (input.failoverPromptAssembler) {
    return { prompt: input.failoverPromptAssembler(promptArgs) };
  }
  return { prompt: input.state.outboundText };
}

export type RetryAttemptOutcome = 'accepted' | 'pre_open_failed' | 'terminal';

export interface RetryInFlightState {
  readonly promise: Promise<RetryAttemptOutcome>;
  readonly resolve: (outcome: RetryAttemptOutcome) => void;
}

interface RetryableMessageEntry {
  readonly key: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly clientMsgId: string;
  readonly userMessageId: string;
  readonly payloadDigest: string;
  readonly destinationDigest: string;
  readonly effectiveMentions: readonly string[];
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly createdAtMs: number;
  inFlight?: RetryInFlightState;
}

export type RetryClaimResult =
  | { readonly kind: 'deduplicated' }
  | {
      readonly kind: 'claimed';
      readonly perceivedIntent?: string;
      readonly companionBrief?: CompanionBriefResult | null;
      readonly finish: (outcome: RetryAttemptOutcome) => void;
    };

export interface ClientMessageRetryOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly nowMs?: () => number;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function buildEntryKey(conversationId: string, clientMsgId: string): string {
  return `${conversationId}\0${clientMsgId}`;
}

function retryField(value: unknown) { return value === undefined ? '__UNSET__' : value; }

export function computeRetryPayloadDigest(input: {
  readonly parsed: ParsedPostMessageInput;
  readonly threadId: string | null;
  readonly resolvedMentions: readonly string[];
}): string {
  const { parsed } = input;
  return sha256Json({
    conversationId: parsed.conversationId,
    threadId: input.threadId,
    senderId: parsed.senderId ?? 'user',
    callerKind: parsed.callerKind ?? null,
    callerId: parsed.callerId ?? null,
    content: parsed.content,
    explicitMentions: parsed.mentions ?? [],
    resolvedMentions: input.resolvedMentions,
    requestedSkills: parsed.requestedSkills ?? [],
    attachments: parsed.attachments ?? [],
    deliveryMode: parsed.deliveryMode ?? 'queue',
    harness: parsed.harness ?? null,
    modelOverride: retryField(parsed.modelOverride),
    effortLevel: retryField(parsed.effortLevel),
    ultracode: retryField(parsed.ultracode),
    fastMode: retryField(parsed.fastMode),
    permissionMode: retryField(parsed.permissionMode),
  });
}

export function computeRetryDestinationDigest(input: {
  readonly conversation: ConversationRecord;
  readonly threadId: string | null;
  readonly targets: readonly ConversationMemberRecord[];
  readonly store: DaemonSqliteStore;
  readonly resolveEffectiveHarness?: (conversationId: string, member: ConversationMemberRecord, threadId?: string | null) => HarnessId;
  readonly defaultStartupModel?: string | null;
}): string {
  const { conversation, threadId, targets, store } = input;
  const runtime = threadId ? resolveScopedRuntimeConfig(store, conversation.id, threadId) : conversation.runtimeConfig;
  return sha256Json({
    threadId,
    cwd: conversation.cwd,
    replyMode: conversation.replyMode,
    dedicatedPartnerId: conversation.dedicatedPartnerId ?? null,
    runtimeHarness: runtime?.harness ?? null,
    runtimeModelOverride: runtime?.modelOverride ?? null,
    defaultStartupModel: input.defaultStartupModel ?? null,
    targets: targets.map((m) => ({
      partnerId: m.partnerId,
      role: m.role,
      harness: input.resolveEffectiveHarness ? input.resolveEffectiveHarness(conversation.id, m, threadId) : m.harness,
      partnerDefaultModel: store.getPartner(m.partnerId)?.defaultModel ?? null,
    })),
  });
}

export class ClientMessageRetryCoordinator {
  readonly #entries = new Map<string, RetryableMessageEntry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #nowMs: () => number;

  constructor(options: ClientMessageRetryOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_RETRY_TTL_MS;
    this.#maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_RETRY_ENTRIES);
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  get size(): number {
    this.pruneExpired();
    return this.#entries.size;
  }

  recordPreOpenFailure(input: {
    readonly conversationId: string;
    readonly threadId: string | null;
    readonly clientMsgId: string;
    readonly userMessageId: string;
    readonly payloadDigest: string;
    readonly destinationDigest: string;
    readonly effectiveMentions: readonly string[];
    readonly perceivedIntent?: string;
    readonly companionBrief?: CompanionBriefResult | null;
  }): void {
    const cleanId = input.clientMsgId.trim();
    if (!cleanId) return;
    this.pruneExpired();
    const key = buildEntryKey(input.conversationId, cleanId);
    if (!this.#entries.has(key) && this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) this.#entries.delete(oldestKey);
    }
    this.#entries.set(key, {
      key,
      conversationId: input.conversationId,
      threadId: input.threadId,
      clientMsgId: cleanId,
      userMessageId: input.userMessageId,
      payloadDigest: input.payloadDigest,
      destinationDigest: input.destinationDigest,
      effectiveMentions: [...input.effectiveMentions],
      ...(input.perceivedIntent !== undefined ? { perceivedIntent: input.perceivedIntent } : {}),
      ...(input.companionBrief !== undefined ? { companionBrief: input.companionBrief } : {}),
      createdAtMs: this.#nowMs(),
    });
  }

  peekRetryEffectiveMentions(conversationId: string, clientMsgId: string, payloadDigest: string): readonly string[] | undefined {
    const entry = this.getValidEntry(conversationId, clientMsgId);
    if (!entry || entry.payloadDigest !== payloadDigest) return undefined;
    return entry.effectiveMentions;
  }

  async tryBeginRetry(input: {
    readonly conversationId: string;
    readonly clientMsgId: string;
    readonly userMessageId: string;
    readonly payloadDigest: string;
    readonly destinationDigest: string;
  }): Promise<RetryClaimResult> {
    while (true) {
      const entry = this.getValidEntry(input.conversationId, input.clientMsgId);
      if (!entry) return { kind: 'deduplicated' };
      if (entry.userMessageId !== input.userMessageId || entry.payloadDigest !== input.payloadDigest || entry.destinationDigest !== input.destinationDigest) {
        return { kind: 'deduplicated' };
      }
      if (entry.inFlight) {
        const outcome = await entry.inFlight.promise;
        if (outcome !== 'pre_open_failed') return { kind: 'deduplicated' };
        continue;
      }
      return { kind: 'claimed', perceivedIntent: entry.perceivedIntent, companionBrief: entry.companionBrief, finish: this.createClaimFinisher(entry) };
    }
  }

  invalidate(conversationId: string, clientMsgId: string): void {
    const cleanId = clientMsgId.trim();
    if (!cleanId) return;
    const key = buildEntryKey(conversationId, cleanId);
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    entry.inFlight?.resolve('terminal');
    entry.inFlight = undefined;
  }

  clearConversation(conversationId: string): void {
    const prefix = `${conversationId}\0`;
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (!key.startsWith(prefix)) continue;
      this.#entries.delete(key);
      entry.inFlight?.resolve('terminal');
      entry.inFlight = undefined;
    }
  }

  private getValidEntry(conversationId: string, clientMsgId: string): RetryableMessageEntry | undefined {
    const cleanId = clientMsgId.trim();
    if (!cleanId) return undefined;
    const key = buildEntryKey(conversationId, cleanId);
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (!entry.inFlight && this.#nowMs() - entry.createdAtMs > this.#ttlMs) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private createClaimFinisher(entry: RetryableMessageEntry): (outcome: RetryAttemptOutcome) => void {
    let resolveFlight!: (outcome: RetryAttemptOutcome) => void;
    const promise = new Promise<RetryAttemptOutcome>((resolve) => { resolveFlight = resolve; });
    const flight: RetryInFlightState = { promise, resolve: resolveFlight };
    entry.inFlight = flight;
    let settled = false;
    return (outcome: RetryAttemptOutcome) => {
      if (settled) return;
      settled = true;
      const isCurrent = this.#entries.get(entry.key) === entry;
      if (!isCurrent || outcome !== 'pre_open_failed' || this.#nowMs() - entry.createdAtMs > this.#ttlMs) {
        if (isCurrent) this.#entries.delete(entry.key);
        resolveFlight(!isCurrent || outcome === 'pre_open_failed' ? 'terminal' : outcome);
        return;
      }
      if (entry.inFlight === flight) entry.inFlight = undefined;
      resolveFlight('pre_open_failed');
    };
  }

  private pruneExpired(): void {
    const now = this.#nowMs();
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (!entry.inFlight && now - entry.createdAtMs > this.#ttlMs) {
        this.#entries.delete(key);
      }
    }
  }
}
