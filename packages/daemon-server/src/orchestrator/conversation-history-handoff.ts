/**
 * Purpose: Epoch handoff packet assembly and cursor hydration helpers for Conversation Rewind and Fork.
 * Context: Ensures forked and rewound conversations rotate to epochNo >= 1 with Turn-0 <epoch_handoff> hydration invariants.
 * Exports/Usage: Export buildConversationHandoffPacket, hydrateForkedConversationEpochs, and rotateRewoundConversationEpochs.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, and ../contracts.ts.
 */
import {
  EPOCH_HANDOFF_MAX_L2_MILESTONES,
  EPOCH_TAIL_VERBATIM_TURNS,
  EpochStore,
  GroupBlackboardStore,
  buildEpochHandoffPacket,
  type EpochHandoffPacket,
} from '../blackboard/index.ts';
import type { ConversationMemberRecord } from '../contracts.ts';

export function buildConversationHandoffPacket(
  blackboard: GroupBlackboardStore,
  conversationId: string,
  epochNo: number,
): EpochHandoffPacket {
  const digests = [
    ...blackboard.listDigests({ scopeType: 'global', status: 'active' }),
    ...blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
    ...blackboard.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
  ];
  const entries = blackboard.listEntries(conversationId, {
    archived: false,
    limit: EPOCH_HANDOFF_MAX_L2_MILESTONES,
    order: 'desc',
  }).reverse();
  const recentTurns = blackboard.listRecentRawMessages(conversationId, EPOCH_TAIL_VERBATIM_TURNS).map((m) => ({
    role: m.senderKind,
    actor: m.senderId,
    content: m.content,
    rawMessageId: m.id,
  }));
  return buildEpochHandoffPacket({
    epochNo,
    digests,
    entries,
    recentTurns,
    tailTurnsLimit: EPOCH_TAIL_VERBATIM_TURNS,
  });
}

function rotateMemberEpochWithHandoff(input: {
  readonly blackboard: GroupBlackboardStore;
  readonly epochStore: EpochStore;
  readonly conversationId: string;
  readonly member: ConversationMemberRecord;
  readonly endEntrySeq: number;
  readonly prevGroupEpoch: number;
}): void {
  const { blackboard, epochStore, conversationId, member, endEntrySeq, prevGroupEpoch } = input;
  const active = epochStore.ensureActiveEpoch(conversationId, member.partnerId, endEntrySeq, member.harness);
  const packet = buildConversationHandoffPacket(blackboard, conversationId, active.epochNo + 1);
  epochStore.rotateEpoch({
    conversationId,
    partnerId: member.partnerId,
    endEntrySeq,
    handoffPacketJson: JSON.stringify(packet),
    nextExternalSessionId: null,
    nextHarness: active.harness ?? member.harness,
  });
  blackboard.upsertCursor({
    conversationId,
    partnerId: member.partnerId,
    lastSeenEntrySeq: endEntrySeq,
    leaseEpoch: prevGroupEpoch,
    lastTurnAtMs: 0,
    estimatedTokens: 0,
  });
}

export function hydrateForkedConversationEpochs(input: {
  readonly blackboard: GroupBlackboardStore;
  readonly epochStore: EpochStore;
  readonly conversationId: string;
  readonly members: readonly ConversationMemberRecord[];
  readonly latestEntrySeq: number;
}): void {
  const { blackboard, epochStore, conversationId, members, latestEntrySeq } = input;
  const prevGroupEpoch = blackboard.getGroupLeaseEpoch(conversationId);
  for (const member of members) {
    rotateMemberEpochWithHandoff({
      blackboard,
      epochStore,
      conversationId,
      member,
      endEntrySeq: latestEntrySeq,
      prevGroupEpoch,
    });
  }
  blackboard.incrementGroupLeaseEpoch(conversationId);
}

export function rotateRewoundConversationEpochs(input: {
  readonly blackboard: GroupBlackboardStore;
  readonly epochStore: EpochStore;
  readonly conversationId: string;
  readonly members: readonly ConversationMemberRecord[];
}): void {
  const { blackboard, epochStore, conversationId, members } = input;
  const latestSeq = blackboard.listEntries(conversationId, { limit: 1, order: 'desc' })[0]?.entrySeq ?? 0;
  const prevGroupEpoch = blackboard.getGroupLeaseEpoch(conversationId);
  for (const member of members) {
    rotateMemberEpochWithHandoff({
      blackboard,
      epochStore,
      conversationId,
      member,
      endEntrySeq: latestSeq,
      prevGroupEpoch,
    });
  }
  blackboard.incrementGroupLeaseEpoch(conversationId);
}
