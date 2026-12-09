/**
 * Purpose: Frozen TypeScript contracts for bundled built-in group templates and one-click restore endpoints.
 * Context: Mirrors @multiagent/daemon-server GET /api/groups/bundled and POST /api/groups/restore-bundled.
 * Exports/Usage: Re-exported from src/types/index.ts for bundledGroupsClient, daemonStore, and RestoreBundledGroupsDialog.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { ConversationRecord, GroupReplyMode } from './index.ts';

export interface BundledGroupTemplateSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly replyMode: GroupReplyMode;
  readonly cwdTemplate: string;
  readonly memberPartnerIds: readonly string[];
  readonly installed: boolean;
  readonly conversationId: string | null;
}

export interface BundledGroupsListResponse {
  readonly groups: readonly BundledGroupTemplateSummary[];
}

export interface RestoreBundledGroupsInput {
  readonly groupIds?: readonly string[];
  readonly overwriteExisting?: boolean;
  readonly restoreMissingPartners?: boolean;
}

export interface RestoreBundledGroupsResult {
  readonly restoredIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly bundledIds: readonly string[];
  readonly restoredPartnerIds: readonly string[];
  readonly conversations: readonly ConversationRecord[];
}
