/**
 * Purpose: Wire contracts for bundled partner templates discovery and one-click restore endpoints.
 * Context: Split from ./contracts.ts to stay within the <= 500 line file limit while keeping DaemonServiceFacade strongly typed.
 * Exports/Usage: Re-exported via './contracts.ts'; defines BundledPartnerTemplateSummary, RestoreBundledPartnersInputSchema, and DaemonBundledPartnersFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import { PartnerIdSchema } from '@multiagent/agent-bridge/contracts';
import type { RegisteredPartnerRecord } from './contracts.ts';

export interface BundledPartnerTemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly protected: boolean;
  readonly installed: boolean;
}

export interface ListBundledPartnersResult {
  readonly items: readonly BundledPartnerTemplateSummary[];
}

export const RestoreBundledPartnersInputSchema = z.object({
  partnerIds: z.array(PartnerIdSchema).optional(),
  overwriteExisting: z.boolean().optional(),
});

export type RestoreBundledPartnersInput = z.input<typeof RestoreBundledPartnersInputSchema>;

export interface RestoreBundledPartnersResult {
  readonly restoredIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly bundledIds: readonly string[];
  readonly partners: readonly RegisteredPartnerRecord[];
}

export interface DaemonBundledPartnersFacade {
  listBundledPartners(): Promise<ListBundledPartnersResult>;
  restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult>;
}
