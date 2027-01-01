/**
 * Purpose: Serialized, epoch-identity-bound DM Turn-0 handoff delivery coordinator with pre-delivery claim release.
 * Context: Prevents Turn-0 <epoch_handoff> loss on destination openSession rejection and avoids duplicate concurrent delivery.
 * Exports/Usage: Export DmEpochHandoffDeliveryCoordinator and DispatchMemberPromptDeps from './dm-epoch-handoff-delivery.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, and ../db/sqlite-store.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type {
  ConversationMemberRecord,
  ConversationRecord,
  MessageDispatchResult,
  PostConversationMessageInputSchema,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import { mapWakeKindToAction } from './conversation-runtime-helpers.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import { isDispatchLocallyAccepted, markConfirmedPreOpenFailure } from './dm-retry-delivery.ts';
import { shouldPreserveUserMessageIdForDispatch } from './group-steer-fallback.ts';
import type { GroupWakeService } from './group-wake-service.ts';
import type { ImportHandoffCoordinator } from './import-handoff-coordinator.ts';
import { appendRequestedSkillsBlock, prepareCoordinatorMemberRequestedSkills } from './requested-skills-helper.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export type ParsedPostMessageInput = ReturnType<typeof PostConversationMessageInputSchema.parse>;

export interface DispatchMemberPromptDeps {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly importCoordinator: ImportHandoffCoordinator;
  readonly groupWakeService: GroupWakeService;
  readonly resolveEffectiveHarness: (conversationId: string, member: ConversationMemberRecord, threadId?: string | null) => HarnessId;
  readonly buildPromptWithThreadAnchor: (conversationId: string, threadId: string | null, partnerId: string, prompt: string) => string;
  readonly defaultStartupModelProvider?: () => string | null | undefined;
}

export interface DispatchMemberPromptInput {
  readonly conversation: ConversationRecord;
  readonly threadId: string | null;
  readonly member: ConversationMemberRecord;
  readonly userMessageId: string;
  readonly parsed: ParsedPostMessageInput;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
}

export class DmEpochHandoffDeliveryCoordinator {
  readonly #tails = new Map<string, Promise<void>>();

  runSerialized<T>(scopeKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(scopeKey) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.#tails.set(scopeKey, tail);
    void tail.finally(() => {
      if (this.#tails.get(scopeKey) === tail) this.#tails.delete(scopeKey);
    });
    return run;
  }

  async dispatchMemberPrompt(
    deps: DispatchMemberPromptDeps,
    input: DispatchMemberPromptInput,
  ): Promise<MessageDispatchResult> {
    const { conversation, threadId, member, userMessageId, parsed } = input;
    const coalesced = deps.groupWakeService.tryCoalesceBusyDispatch({
      conversation, threadId, partnerId: member.partnerId, userMessageId, content: parsed.content, deliveryMode: parsed.deliveryMode,
    });
    if (coalesced) return coalesced;
    const scopeKey = buildScopeKey(parsed.conversationId, threadId, member.partnerId);
    return deps.sessionPool.runScopeSerialized(scopeKey, () => this.executeMemberDispatch(deps, input, true));
  }

  private async executeMemberDispatch(
    deps: DispatchMemberPromptDeps,
    input: DispatchMemberPromptInput,
    deferHandoffCommit: boolean,
  ): Promise<MessageDispatchResult> {
    const { conversation, threadId, member, userMessageId, parsed, perceivedIntent, companionBrief } = input;
    const harness = resolveMemberHarnessOrMarkPreOpen(deps, parsed.conversationId, member, threadId);
    const basePrompt = deps.buildPromptWithThreadAnchor(parsed.conversationId, threadId, member.partnerId, parsed.content);
    const handoffPrompt = await deps.importCoordinator.prepareFirstTurnHandoff({
      conversation, threadId, member, harness, userMessageId, rawUserContent: parsed.content, basePromptText: basePrompt,
    });
    const { promptBlock } = await prepareCoordinatorMemberRequestedSkills({
      sessionPool: deps.sessionPool, conversationId: parsed.conversationId, threadId, partnerId: member.partnerId,
      harness, cwd: conversation.cwd, explicitIds: parsed.requestedSkills, messageText: parsed.content,
    });
    const assembled = deps.blackboard.assembleOutboundPromptWithMeta({
      conversationId: parsed.conversationId, threadId, partnerId: member.partnerId, harness,
      userText: handoffPrompt, perceivedIntent, companionBrief, triggerMessageId: userMessageId,
      ...(deferHandoffCommit ? { deferHandoffCommit: true } : {}),
    });
    const claimToken = deferHandoffCommit ? assembled.handoffClaimToken : undefined;
    try {
      const receipt = await deps.sessionPool.dispatchToScope(
        buildDispatchScopePayload(deps, input, harness, handoffPrompt, promptBlock, assembled),
      );
      if (claimToken) deps.blackboard.commitEpochHandoffDelivery(assembled.epochId, claimToken);
      return { partnerId: member.partnerId, action: mapWakeKindToAction(receipt.wakeKind), receipt };
    } catch (err) {
      if (claimToken) {
        if (isDispatchLocallyAccepted(err)) deps.blackboard.commitEpochHandoffDelivery(assembled.epochId, claimToken);
        else deps.blackboard.releaseEpochHandoffClaim(assembled.epochId, claimToken);
      }
      throw err;
    }
  }
}

function resolveMemberHarnessOrMarkPreOpen(
  deps: DispatchMemberPromptDeps, conversationId: string, member: ConversationMemberRecord, threadId: string | null,
): HarnessId {
  try {
    return deps.resolveEffectiveHarness(conversationId, member, threadId);
  } catch (err) {
    markConfirmedPreOpenFailure(err);
    throw err;
  }
}

function buildDispatchScopePayload(
  deps: DispatchMemberPromptDeps,
  input: DispatchMemberPromptInput,
  harness: HarnessId,
  handoffPrompt: string,
  promptBlock: string,
  assembled: { readonly prompt: string; readonly forceFresh: boolean },
) {
  const { conversation, threadId, member, userMessageId, parsed, perceivedIntent, companionBrief } = input;
  return {
    conversationId: parsed.conversationId, threadId, partnerId: member.partnerId, harness, cwd: conversation.cwd,
    promptText: appendRequestedSkillsBlock(assembled.prompt, promptBlock),
    routeModelId: resolveEffectiveRoutingModel({
      convModelOverride: resolveScopedRuntimeConfig(deps.store, conversation.id, threadId)?.modelOverride,
      partnerDefaultModel: deps.store.getPartner(member.partnerId)?.defaultModel,
      defaultStartupModel: deps.defaultStartupModelProvider?.(),
    }),
    rawPromptText: appendRequestedSkillsBlock(handoffPrompt, promptBlock),
    perceivedIntent, companionBrief,
    ...(assembled.forceFresh ? { forceFresh: true } : {}),
    ...(shouldPreserveUserMessageIdForDispatch(conversation, parsed.deliveryMode) ? { messageId: userMessageId } : {}),
    ...(parsed.attachments && parsed.attachments.length > 0 ? { attachments: parsed.attachments } : {}),
    deliveryMode: parsed.deliveryMode ?? 'queue',
    provenance: { callerId: parsed.senderId ?? 'user', callerKind: 'lead' as const, attested: true },
    targetIsLead: member.role === 'lead',
  };
}
