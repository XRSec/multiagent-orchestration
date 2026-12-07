/**
 * Purpose: Frozen TypeScript contracts for bundled built-in partner templates and one-click restore endpoints.
 * Context: Mirrors @multiagent/daemon-server GET /api/partners/bundled and POST /api/partners/restore-bundled.
 * Exports/Usage: Re-exported from src/types/index.ts for bundledPartnersClient, daemonStore, and RestoreBundledPartnersDialog.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { RegisteredPartnerRecord } from './index.ts';

export interface BundledPartnerTemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly protected: boolean;
  readonly installed: boolean;
}

export interface BundledPartnersListResponse {
  readonly items: readonly BundledPartnerTemplateSummary[];
}

export interface RestoreBundledPartnersInput {
  readonly partnerIds?: readonly string[];
  readonly overwriteExisting?: boolean;
}

export interface RestoreBundledPartnersResult {
  readonly restoredIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly bundledIds: readonly string[];
  readonly partners: readonly RegisteredPartnerRecord[];
}
