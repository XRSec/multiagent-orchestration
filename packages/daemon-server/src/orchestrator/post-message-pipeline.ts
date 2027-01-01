/**
 * Purpose: Deferred-broadcast postMessage orchestration pipeline with pre-dispatch failure rollback.
 * Context: Executes rollover wait, pre-turn perception, target selection, and snapshots before publishing message_created SSE.
 * Exports/Usage: Export assertConversationWritable, executePostMessagePipeline, PostMessagePipelineInput, and PostMessagePipelineDeps.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./conversation-runtime-helpers.ts.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type { GroupBlackboardStore } from '../blackboard/group-blackboard-store.ts';
import type {
  ChatMessageRecord,
  ConversationMemberRecord,
  ConversationRecord,
  DaemonStreamEnvelope,
  DaemonStreamPayload,
  MessageDispatchResult,
  PostConversationMessageInputSchema,
  SenderKind,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { markMessageQueuedPending } from '../db/queued-message-reanchor.ts';
import { dt } from '../i18n/index.ts';
import type { BlackboardCoordinator, PreTurnPerceptionWithBrief } from './blackboard-coordinator.ts';
import type { ConversationHistoryService } from './conversation-history-service.ts';
import { buildChatMessageLinkContextBlock } from './chat-message-link.ts';
import { applyHumanTakeoverDistillActivation, buildPostMessageCallerMeta } from './conversation-origin-helper.ts';
import {
  excludeGuideOnlyTargets,
  resolveEffectivePostMessageMentions,
  selectConversationTargets,
} from './conversation-runtime-helpers.ts';
import {
  computeRetryDestinationDigest,
  computeRetryPayloadDigest,
  isConfirmedPreOpenFailure,
  isDispatchLocallyAccepted,
  type ClientMessageRetryCoordinator,
} from './dm-retry-delivery.ts';
import {
  markMixedDispatchAlreadyDelivered,
  shouldEmitQueueUpdatedAfterDispatch,
} from './group-steer-fallback.ts';
import { mergePerceptionMentionsIfImplicit } from './group-wake-service.ts';
import { getFederationServiceForStore, type HostPostRoutingPlan } from '../federation/federation-service.ts';
import { resolveRuntimeExtraDirsForConversation } from '../projects/project-runtime-context.ts';
import type { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

type ParsedPostMessageInput = ReturnType<typeof PostConversationMessageInputSchema.parse>;

export interface PostMessagePipelineInput {
  readonly baseConversation: ConversationRecord;
  readonly threadId: string | null;
  readonly parsed: ParsedPostMessageInput;
}

export interface PostMessagePipelineDeps {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly blackboard: BlackboardCoordinator;
  readonly snapshotService: WorkspaceSnapshotService;
  readonly historyService: ConversationHistoryService;
  readonly appendChatMessage: (input: {
    conversationId: string;
    threadId?: string | null;
    senderKind: SenderKind;
    senderId: string;
    content: string;
    mentions?: string[];
    clientMsgId?: string;
    turnId?: string;
    meta?: Record<string, unknown>;
    deferBroadcast?: boolean;
  }) => { message: ChatMessageRecord; deduplicated: boolean };
  readonly broadcastMessageCreated: (message: ChatMessageRecord) => DaemonStreamEnvelope;
  readonly emitConversationUpserted: (conversation: ConversationRecord) => void;
  readonly emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
  readonly dispatchMemberPrompt: (
    conversation: ConversationRecord,
    threadId: string | null,
    member: ConversationMemberRecord,
    userMessageId: string,
    parsed: ParsedPostMessageInput,
    perceivedIntent?: string,
    companionBrief?: CompanionBriefResult | null,
  ) => Promise<MessageDispatchResult>;
  readonly retryDelivery?: ClientMessageRetryCoordinator;
  readonly resolveEffectiveHarness?: (conversationId: string, member: ConversationMemberRecord, threadId?: string | null) => HarnessId;
  readonly defaultStartupModelProvider?: () => string | null | undefined;
}

interface PreFlightResult {
  readonly conversation: ConversationRecord;
  readonly perception: PreTurnPerceptionWithBrief;
  readonly targets: readonly ConversationMemberRecord[];
  readonly skipped: readonly ConversationMemberRecord[];
}

function rollbackUnbroadcastMessage(store: DaemonSqliteStore, messageId: string): void {
  try {
    store.db.prepare('DELETE FROM turn_file_snapshots WHERE user_message_id = ?').run(messageId);
  } catch {
    // Best-effort cleanup; snapshot row or table may not exist.
  }
  try {
    store.db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
  } catch {
    // Best-effort cleanup; never mask the original pre-dispatch error.
  }
}

function recordSkippedTargets(
  emitStreamEvent: PostMessagePipelineDeps['emitStreamEvent'],
  conversationId: string,
  threadId: string | null,
  skipped: readonly ConversationMemberRecord[],
): MessageDispatchResult[] {
  return skipped.map((member) => {
    emitStreamEvent({
      conversationId,
      threadId,
      payload: { type: 'partner_skipped', partnerId: member.partnerId, reason: 'not_mentioned' },
    });
    return { partnerId: member.partnerId, action: 'skipped', reason: 'not_mentioned' };
  });
}

async function runPreFlightAndResolveTargets(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  mentions: string[],
  hostRouting?: HostPostRoutingPlan,
): Promise<PreFlightResult> {
  const { parsed, threadId, baseConversation } = input;
  const conversation = applyHumanTakeoverDistillActivation({
    store: deps.store,
    blackboardStore: deps.blackboardStore,
    conversation: baseConversation,
    callerKind: parsed.callerKind,
    emitConversationUpserted: deps.emitConversationUpserted,
  });
  await deps.blackboard.awaitPendingRollovers(parsed.conversationId);
  const perception = await deps.blackboard.runPreTurnPerception({
    conversation,
    threadId,
    userText: parsed.content,
    explicitMentions: mentions,
    rawMessageId: userMessage.id,
  });
  const effectiveMentions = hostRouting && hostRouting.federated.localTargets.length > 0
    ? hostRouting.federated.localTargets
    : mergePerceptionMentionsIfImplicit(mentions, parsed.mentions, perception.targetPartnerIds);
  const { targets: rawTargets, skipped } = hostRouting?.suppressFallbackLocalWake
    ? { targets: [] as ConversationMemberRecord[], skipped: [...conversation.members] }
    : selectConversationTargets(conversation, effectiveMentions);
  const partnerMap = new Map(deps.store.listPartners().map((p) => [p.partnerId, p]));
  const { targets } = excludeGuideOnlyTargets(rawTargets, partnerMap);
  if (targets.length > 0) {
    const extraDirs = resolveRuntimeExtraDirsForConversation(deps.store.db, conversation);
    await deps.snapshotService.capturePreTurnSnapshot({
      conversationId: parsed.conversationId,
      threadId,
      userMessageId: userMessage.id,
      messageRowId: userMessage.rowId,
      cwd: conversation.cwd,
      ...(extraDirs.length > 0 ? { extraDirs } : {}),
    });
  }
  return { conversation, perception, targets, skipped };
}

async function dispatchTargets(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  preFlight: PreFlightResult,
  options?: { readonly emitSkippedEvents?: boolean; readonly onTargetAccepted?: () => void; readonly rawUserContent?: string },
): Promise<MessageDispatchResult[]> {
  const { parsed, threadId } = input;
  const { conversation, perception, targets, skipped } = preFlight;
  const dispatches: MessageDispatchResult[] = options?.emitSkippedEvents === false
    ? skipped.map((m) => ({ partnerId: m.partnerId, action: 'skipped', reason: 'not_mentioned' }))
    : recordSkippedTargets(deps.emitStreamEvent, parsed.conversationId, threadId, skipped);
  const rawUserContent = options?.rawUserContent ?? parsed.content;
  for (const member of targets) {
    const linkBlock = buildChatMessageLinkContextBlock({
      store: deps.store,
      currentConversation: conversation,
      targetMember: member,
      content: rawUserContent,
    });
    const memberParsed = linkBlock ? { ...parsed, content: `${parsed.content}\n\n${linkBlock}` } : parsed;
    dispatches.push(
      await deps.dispatchMemberPrompt(
        conversation, threadId, member, userMessage.id, memberParsed, perception.perceivedIntent, perception.companionBrief,
      ),
    );
    options?.onTargetAccepted?.();
  }
  if (shouldEmitQueueUpdatedAfterDispatch(conversation, dispatches, parsed.deliveryMode)) {
    deps.historyService.emitQueueUpdated(parsed.conversationId, threadId);
  }
  return dispatches;
}

function isPureQueuedDispatch(
  targets: readonly ConversationMemberRecord[],
  dispatches: readonly MessageDispatchResult[],
): boolean {
  if (targets.length === 0) return false;
  const nonSkipped = dispatches.filter((d) => d.action !== 'skipped');
  return nonSkipped.length > 0 && nonSkipped.every((d) => d.action === 'queued');
}

export function assertConversationWritable(conversation: ConversationRecord): void {
  if (conversation.archivedAt !== null) {
    throw Object.assign(
      new Error(dt('orchestrator.conversationArchived')),
      { status: 409, code: 'CONVERSATION_ARCHIVED' },
    );
  }
  if (conversation.trashedAt !== null) {
    throw Object.assign(
      new Error(dt('orchestrator.conversationTrashed')),
      { status: 409, code: 'CONVERSATION_TRASHED' },
    );
  }
}

function resolveMemberMentionsForPipeline(
  store: DaemonSqliteStore,
  conversation: ConversationRecord,
  content: string,
  explicitMentions?: readonly string[],
): string[] {
  const partnerNameById = new Map(store.listPartners().map((p) => [p.partnerId, p.name]));
  const candidates = conversation.members.map((m) => ({ partnerId: m.partnerId, name: partnerNameById.get(m.partnerId) ?? null }));
  return resolveEffectivePostMessageMentions(content, explicitMentions, candidates);
}

function applyQueuedPendingOutcome(
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  targets: readonly ConversationMemberRecord[],
  dispatches: MessageDispatchResult[],
): { userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] } {
  if (isPureQueuedDispatch(targets, dispatches)) {
    const marked = markMessageQueuedPending(deps.store, userMessage.id, userMessage.createdAt);
    if (marked) {
      deps.broadcastMessageCreated(marked);
      return { userMessage: marked, dispatches };
    }
  } else if (dispatches.some((d) => d.action === 'queued')) {
    markMixedDispatchAlreadyDelivered(deps.store, userMessage.id, userMessage.createdAt);
  }
  return { userMessage, dispatches };
}

function buildRetryDestinationDigest(
  deps: PostMessagePipelineDeps,
  conversation: ConversationRecord,
  threadId: string | null,
  targets: readonly ConversationMemberRecord[],
): string {
  return computeRetryDestinationDigest({
    conversation, threadId, targets, store: deps.store,
    resolveEffectiveHarness: deps.resolveEffectiveHarness,
    defaultStartupModel: deps.defaultStartupModelProvider?.(),
  });
}

async function finalizeAndDispatchPostMessage(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  mentions: string[],
  fedService: ReturnType<typeof getFederationServiceForStore>,
  hostRouting: HostPostRoutingPlan | undefined,
  commitBroadcast: () => void,
): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }> {
  const { parsed, threadId } = input;
  if (deps.blackboard.isCompactOrLearnCommand(parsed.content)) {
    await deps.blackboard.handleCompactOrLearnCommand(parsed.conversationId, threadId);
    commitBroadcast();
    return { userMessage, dispatches: [] };
  }
  const preFlight = await runPreFlightAndResolveTargets(input, deps, userMessage, mentions, hostRouting);
  commitBroadcast();
  await fedService?.afterHostPostMessageBroadcast({
    conversation: preFlight.conversation, userMessage, content: parsed.content, routing: hostRouting,
  });
  const rosterBlock = hostRouting ? fedService?.buildFederatedRosterForConversation(parsed.conversationId) : '';
  const dispatchInput = rosterBlock
    ? { ...input, parsed: { ...parsed, content: `${parsed.content}\n\n${rosterBlock}` } }
    : input;
  let acceptedCount = 0;
  try {
    const dispatches = await dispatchTargets(dispatchInput, deps, userMessage, preFlight, {
      onTargetAccepted: () => { acceptedCount += 1; },
      rawUserContent: parsed.content,
    });
    const latestUserMessage = deps.store.getMessageById(userMessage.id) ?? userMessage;
    return applyQueuedPendingOutcome(deps, latestUserMessage, preFlight.targets, dispatches);
  } catch (err) {
    recordRetryablePreOpenFailureIfEligible({
      input, deps, userMessage, preFlight, mentions, hostRouting, acceptedCount, err,
    });
    throw err;
  }
}

function recordRetryablePreOpenFailureIfEligible(params: {
  readonly input: PostMessagePipelineInput;
  readonly deps: PostMessagePipelineDeps;
  readonly userMessage: ChatMessageRecord;
  readonly preFlight: PreFlightResult;
  readonly mentions: readonly string[];
  readonly hostRouting: HostPostRoutingPlan | undefined;
  readonly acceptedCount: number;
  readonly err: unknown;
}): void {
  const { input, deps, userMessage, preFlight, mentions, hostRouting, acceptedCount, err } = params;
  const cleanClientId = input.parsed.clientMsgId?.trim();
  if (!cleanClientId || !deps.retryDelivery || preFlight.targets.length === 0) return;
  if (hostRouting?.federated.remoteTargets.length) return;
  if (acceptedCount > 0 || isDispatchLocallyAccepted(err) || !isConfirmedPreOpenFailure(err)) return;
  const effectiveMentions = hostRouting && hostRouting.federated.localTargets.length > 0
    ? hostRouting.federated.localTargets
    : mergePerceptionMentionsIfImplicit(mentions, input.parsed.mentions, preFlight.perception.targetPartnerIds);
  deps.retryDelivery.recordPreOpenFailure({
    conversationId: input.parsed.conversationId, threadId: input.threadId, clientMsgId: cleanClientId, userMessageId: userMessage.id,
    payloadDigest: computeRetryPayloadDigest({ parsed: input.parsed, threadId: input.threadId, resolvedMentions: mentions }),
    destinationDigest: buildRetryDestinationDigest(deps, preFlight.conversation, input.threadId, preFlight.targets),
    effectiveMentions, perceivedIntent: preFlight.perception.perceivedIntent, companionBrief: preFlight.perception.companionBrief,
  });
}

async function preparePreOpenRetryContext(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  mentions: readonly string[],
  fedService: ReturnType<typeof getFederationServiceForStore>,
  hostRouting: HostPostRoutingPlan | undefined,
) {
  const cleanClientId = input.parsed.clientMsgId?.trim();
  if (!cleanClientId || !deps.retryDelivery || hostRouting?.federated.remoteTargets.length) return null;
  const payloadDigest = computeRetryPayloadDigest({ parsed: input.parsed, threadId: input.threadId, resolvedMentions: mentions });
  const effectiveMentions = deps.retryDelivery.peekRetryEffectiveMentions(input.parsed.conversationId, cleanClientId, payloadDigest);
  if (!effectiveMentions) return null;
  const { targets: rawTargets, skipped } = hostRouting?.suppressFallbackLocalWake
    ? { targets: [] as ConversationMemberRecord[], skipped: [...input.baseConversation.members] }
    : selectConversationTargets(input.baseConversation, effectiveMentions);
  const partnerMap = new Map(deps.store.listPartners().map((p) => [p.partnerId, p]));
  const { targets } = excludeGuideOnlyTargets(rawTargets, partnerMap);
  const destinationDigest = buildRetryDestinationDigest(deps, input.baseConversation, input.threadId, targets);
  const claim = await deps.retryDelivery.tryBeginRetry({
    conversationId: input.parsed.conversationId, clientMsgId: cleanClientId, userMessageId: userMessage.id, payloadDigest, destinationDigest,
  });
  if (claim.kind === 'deduplicated') return null;
  const rosterBlock = hostRouting ? fedService?.buildFederatedRosterForConversation(input.parsed.conversationId) : '';
  const dispatchInput = rosterBlock
    ? { ...input, parsed: { ...input.parsed, content: `${input.parsed.content}\n\n${rosterBlock}` } }
    : input;
  const preFlight: PreFlightResult = {
    conversation: input.baseConversation, targets, skipped,
    perception: { bypassed: true, targetPartnerIds: effectiveMentions, immediatePatches: [], perceivedIntent: claim.perceivedIntent ?? '', companionBrief: claim.companionBrief },
  };
  return { targets, claim, dispatchInput, preFlight };
}

async function tryRetryPreOpenFailedMessage(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
  userMessage: ChatMessageRecord,
  mentions: readonly string[],
  fedService: ReturnType<typeof getFederationServiceForStore>,
  hostRouting: HostPostRoutingPlan | undefined,
): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }> {
  const ctx = await preparePreOpenRetryContext(input, deps, userMessage, mentions, fedService, hostRouting);
  if (!ctx) return { userMessage, dispatches: [] };
  let acceptedCount = 0;
  try {
    const dispatches = await dispatchTargets(ctx.dispatchInput, deps, userMessage, ctx.preFlight, {
      emitSkippedEvents: false,
      onTargetAccepted: () => { acceptedCount += 1; },
      rawUserContent: input.parsed.content,
    });
    ctx.claim.finish('accepted');
    const latestUserMessage = deps.store.getMessageById(userMessage.id) ?? userMessage;
    return applyQueuedPendingOutcome(deps, latestUserMessage, ctx.targets, dispatches);
  } catch (err) {
    const preOpenRetryable = acceptedCount === 0 && !isDispatchLocallyAccepted(err) && isConfirmedPreOpenFailure(err);
    ctx.claim.finish(preOpenRetryable ? 'pre_open_failed' : 'terminal');
    throw err;
  }
}

export async function executePostMessagePipeline(
  input: PostMessagePipelineInput,
  deps: PostMessagePipelineDeps,
): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }> {
  assertConversationWritable(input.baseConversation);
  const { parsed, threadId } = input;
  const mentions = resolveMemberMentionsForPipeline(deps.store, input.baseConversation, parsed.content, parsed.mentions);
  const fedService = getFederationServiceForStore(deps.store);
  const peerRedirect = fedService?.tryHandlePeerPostMessage({
    conversation: input.baseConversation, threadId, content: parsed.content, mentions, clientMsgId: parsed.clientMsgId,
  });
  if (peerRedirect) return peerRedirect;

  const baseMeta = buildPostMessageCallerMeta(parsed);
  const hostPlan = fedService?.prepareHostPostMessage({
    conversation: input.baseConversation, content: parsed.content, explicitMentions: parsed.mentions, baseMeta,
  });
  const meta = hostPlan?.meta ?? baseMeta;
  const { message: userMessage, deduplicated } = deps.appendChatMessage({
    conversationId: parsed.conversationId, threadId, senderKind: 'user', senderId: parsed.senderId ?? 'user',
    content: parsed.content, mentions, clientMsgId: parsed.clientMsgId, ...(meta ? { meta } : {}), deferBroadcast: true,
  });
  if (deduplicated) {
    return tryRetryPreOpenFailedMessage(input, deps, userMessage, mentions, fedService, hostPlan?.routing);
  }
  if (parsed.clientMsgId?.trim()) deps.retryDelivery?.invalidate(parsed.conversationId, parsed.clientMsgId);

  let broadcastDone = false;
  const commitBroadcast = (): void => {
    if (broadcastDone) return;
    broadcastDone = true;
    deps.broadcastMessageCreated(userMessage);
  };
  try {
    return await finalizeAndDispatchPostMessage(input, deps, userMessage, mentions, fedService, hostPlan?.routing, commitBroadcast);
  } catch (err) {
    if (!broadcastDone) rollbackUnbroadcastMessage(deps.store, userMessage.id);
    throw err;
  }
}
