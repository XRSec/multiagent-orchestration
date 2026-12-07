/**
 * Purpose: Wire contracts for the 1:1 Companion Distiller inspection snapshot API (GET /api/conversations/:id/companion).
 * Context: Split from ./contracts.ts to stay within the <= 500 line file limit while preserving strict facade typing.
 * Exports/Usage: Re-exported via './contracts.ts'; defines ConversationCompanionSnapshot and DaemonCompanionFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ./blackboard/types.ts.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { BlackboardDigestRecord } from './blackboard/types.ts';

export interface ConversationCompanionSessionInfo {
  readonly daemonSessionId: string | null;
  readonly externalSessionId: string | null;
  readonly harness: HarnessId | null;
  readonly model: string | null;
  readonly cumulativeTokens: number;
  readonly tokenWatermark: number;
  readonly updatedAt: string | null;
}

export interface ConversationCompanionEntry {
  readonly entrySeq: number;
  readonly actorId: string;
  readonly summary: string;
  readonly fact: string | null;
  readonly inferredIntent: string | null;
  readonly touchedFiles: readonly string[];
  readonly rawBytes: number;
  readonly createdAt: string;
}

export interface ConversationCompanionSnapshot {
  readonly conversationId: string;
  readonly active: boolean;
  readonly distillMode?: 'auto' | 'off';
  readonly session: ConversationCompanionSessionInfo;
  readonly entries: readonly ConversationCompanionEntry[];
  readonly activeDigests: readonly BlackboardDigestRecord[];
}

export interface DaemonCompanionFacade {
  getConversationCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot;
}
