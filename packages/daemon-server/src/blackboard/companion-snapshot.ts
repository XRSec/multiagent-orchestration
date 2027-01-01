/**
 * Purpose: Pure SQLite snapshot builder for 1:1 Companion Distiller session state, active digests, and distilled E-seq entries.
 * Context: Powers BlackboardCoordinator.getConversationCompanionSnapshot without inflating blackboard-coordinator.ts beyond 500 lines.
 * Exports/Usage: Export buildConversationCompanionSnapshot from './companion-snapshot.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./companion-distiller.ts, ./companion-session-store.ts, ./group-blackboard-store.ts.
 */
import type {
  ConversationCompanionEntry,
  ConversationCompanionSessionInfo,
  ConversationCompanionSnapshot,
} from '../contracts-companion.ts';
import { COMPANION_TOKEN_WATERMARK } from './companion-distiller.ts';
import type { CompanionSessionRecord, CompanionSessionStore } from './companion-session-store.ts';
import type { ExtendedBlackboardEntryRecord, GroupBlackboardStore } from './group-blackboard-store.ts';

export interface BuildCompanionSnapshotInput {
  readonly conversationId: string;
  readonly trashed?: boolean;
  readonly blackboard: GroupBlackboardStore;
  readonly sessionStore: CompanionSessionStore;
  readonly tokenWatermark?: number;
  readonly entriesLimit?: number;
}

function mapCompanionSession(
  record: CompanionSessionRecord | undefined,
  tokenWatermark: number,
): ConversationCompanionSessionInfo {
  if (!record) {
    return {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark,
      updatedAt: null,
    };
  }
  return {
    daemonSessionId: record.daemonSessionId,
    externalSessionId: record.externalSessionId,
    harness: record.harness,
    model: record.model,
    cumulativeTokens: record.cumulativeTokens,
    tokenWatermark,
    updatedAt: record.updatedAt,
  };
}

function mapCompanionEntry(entry: ExtendedBlackboardEntryRecord): ConversationCompanionEntry {
  return {
    entrySeq: entry.entrySeq,
    actorId: entry.actorId,
    summary: entry.summary,
    fact: entry.fact ?? null,
    inferredIntent: entry.inferredIntent ?? null,
    touchedFiles: [...entry.touchedFiles],
    rawBytes: entry.rawBytes,
    createdAt: entry.createdAt,
  };
}

export function buildConversationCompanionSnapshot(
  input: BuildCompanionSnapshotInput,
): ConversationCompanionSnapshot {
  const tokenWatermark = input.tokenWatermark ?? COMPANION_TOKEN_WATERMARK;
  const entriesLimit = Math.max(1, Math.min(200, input.entriesLimit ?? 80));
  const sessionRow = input.sessionStore.get(input.conversationId);
  const recentEntries = input.blackboard
    .listEntries(input.conversationId, { archived: false, limit: entriesLimit, order: 'desc' })
    .reverse()
    .map(mapCompanionEntry);
  const activeDigests = input.blackboard.listDigests({
    conversationId: input.conversationId,
    status: 'active',
  });
  const distillMode = input.blackboard.getConversationDistillMode(input.conversationId);
  const active = input.trashed
    ? false
    : distillMode === 'off' && !sessionRow
      ? false
      : Boolean(sessionRow) || recentEntries.length > 0 || activeDigests.length > 0;

  return {
    conversationId: input.conversationId,
    active,
    distillMode,
    session: mapCompanionSession(sessionRow, tokenWatermark),
    entries: recentEntries,
    activeDigests,
  };
}
