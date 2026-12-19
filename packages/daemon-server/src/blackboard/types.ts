/**
 * Purpose: Type definitions for SQLite Group Blackboard entries, digests, partner cursors, and L0 perception.
 * Context: Shared across GroupBlackboardStore, perception-distiller, and compact-learn in Phase 7 Module B.
 * Exports/Usage: Imported by ./group-blackboard-store.ts, ./perception-distiller.ts, ./compact-learn.ts, and ./index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */

import type {
  BlackboardEntryPayload,
  GroupAffairsSnapshot,
  GroupWorkflowSnapshot,
} from './workflow-types.ts';

export * from './workflow-types.ts';

export type DigestScopeType = 'global' | 'workspace' | 'group';
export type DigestStatus = 'active' | 'superseded' | 'revoked';
export type DigestPrefix = 'G' | 'W' | 'S' | 'U';

export interface BlackboardEntryRecord {
  readonly threadId?: string | null;
  readonly id: string;
  readonly conversationId: string;
  readonly entrySeq: number;
  readonly actorId: string;
  readonly summary: string;
  readonly rawMessageId: string | null;
  readonly rawBytes: number;
  readonly touchedFiles: readonly string[];
  readonly archived: boolean;
  readonly createdAt: string;
  readonly payload?: BlackboardEntryPayload | null;
  readonly affairId?: string | null;
  readonly topic?: string | null;
  readonly subIndex?: number;
}

export interface AppendBlackboardEntryInput {
  readonly threadId?: string | null;
  readonly id?: string;
  readonly conversationId: string;
  readonly actorId: string;
  readonly summary: string;
  readonly rawMessageId?: string | null;
  readonly rawBytes?: number;
  readonly touchedFiles?: readonly string[];
  readonly createdAt?: string;
  readonly payload?: BlackboardEntryPayload | null;
  readonly affairId?: string | null;
  readonly topic?: string | null;
  readonly subIndex?: number;
}

export interface BlackboardDigestRecord {
  readonly id: string;
  readonly scopeType: DigestScopeType;
  readonly conversationId: string | null;
  readonly workspaceRoot?: string | null;
  readonly keyId: string;
  readonly content: string;
  readonly status: DigestStatus;
  readonly supersededBy: string | null;
  readonly updatedAt: string;
}

export interface PartnerGroupCursorRecord {
  readonly conversationId: string;
  readonly partnerId: string;
  readonly lastSeenEntrySeq: number;
  readonly leaseEpoch: number;
  readonly lastTurnAtMs: number;
  readonly estimatedTokens: number;
}

export type DigestPatch =
  | {
      readonly op: 'ADD';
      readonly scopeType: DigestScopeType;
      readonly keyId?: string;
      readonly prefix?: DigestPrefix;
      readonly workspaceRoot?: string | null;
      readonly content: string;
    }
  | {
      readonly op: 'SUPERSEDE';
      readonly scopeType?: DigestScopeType;
      readonly targetKeyId: string;
      readonly newKeyId?: string;
      readonly workspaceRoot?: string | null;
      readonly content: string;
    }
  | {
      readonly op: 'REVOKE';
      readonly scopeType?: DigestScopeType;
      readonly targetKeyId: string;
      readonly workspaceRoot?: string | null;
    };

export interface BlackboardPageResult {
  readonly entries: readonly BlackboardEntryRecord[];
  readonly nextCursor: number | null;
  readonly total: number;
}

export interface BlackboardSearchResult {
  readonly digests: readonly BlackboardDigestRecord[];
  readonly entries: readonly BlackboardEntryRecord[];
}

export interface ProjectedBlackboardEntry {
  readonly id?: string;
  readonly conversationId?: string;
  readonly entrySeq: number;
  readonly actorId: string;
  readonly summary: string;
  readonly fact?: string | null;
  readonly inferredIntent?: string | null;
  readonly rawMessageId?: string | null;
  readonly rawBytes?: number;
  readonly touchedFiles: readonly string[];
  readonly archived?: boolean;
  readonly createdAt: string;
  readonly cwd?: string | null;
  readonly payload?: BlackboardEntryPayload | null;
  readonly topic?: string | null;
  readonly affairId?: string | null;
  readonly subIndex?: number;
  readonly userRequest?: BlackboardEntryPayload['userRequest'];
  readonly companionUnderstanding?: BlackboardEntryPayload['companionUnderstanding'];
  readonly botReply?: BlackboardEntryPayload['botReply'];
  readonly workflow?: BlackboardEntryPayload['workflow'];
}

export interface BlackboardJsonProjection {
  readonly conversationId: string;
  readonly leaseEpoch: number;
  readonly boardRevision?: number;
  readonly updatedAt: string;
  readonly digests: {
    readonly global: readonly BlackboardDigestRecord[];
    readonly workspace?: readonly BlackboardDigestRecord[];
    readonly group: readonly BlackboardDigestRecord[];
  };
  readonly entries: readonly ProjectedBlackboardEntry[];
  readonly cursors: readonly PartnerGroupCursorRecord[];
  readonly affairs?: GroupAffairsSnapshot;
  readonly workflow?: GroupWorkflowSnapshot | null;
}
