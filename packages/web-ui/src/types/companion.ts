/**
 * Purpose: Companion session, subagent pane, and conversation companion snapshot contracts.
 * Context: Split from src/types/index.ts to respect the <= 500-line file budget cleanly.
 * Exports/Usage: Re-exported from './index.ts' for daemonClient, stores, and companion/subagent UI panels.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type { HarnessId } from './index.ts';
import type { BlackboardDigestRecord } from './phase7.ts';
import type { SubagentPaneEntry as BaseSubagentPaneEntry } from './trajectory.ts';

export type SubagentPaneKind = 'subagent' | 'managed' | 'companion';

export interface SubagentPaneEntry extends BaseSubagentPaneEntry {
  readonly kind?: SubagentPaneKind;
  readonly toolCallId?: string;
}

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
