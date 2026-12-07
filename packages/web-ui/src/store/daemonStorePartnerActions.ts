/**
 * Purpose: Store actions for listing and restoring bundled built-in partner templates.
 * Context: Keeps daemonStore.ts <= 500 lines while exposing PartnerBundledStoreActions to RestoreBundledPartnersDialog.
 * Exports/Usage: Export PartnerBundledStoreActions and buildPartnerBundledActions for daemonStore.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../api/bundledPartnersClient.ts.
 */
import {
  listBundledPartners as listBundledPartnersApi,
  restoreBundledPartners as restoreBundledPartnersApi,
} from '../api/bundledPartnersClient.ts';
import type {
  BundledPartnerTemplateSummary,
  RestoreBundledPartnersInput,
  RestoreBundledPartnersResult,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface PartnerBundledStoreActions {
  listBundledPartners(): Promise<BundledPartnerTemplateSummary[]>;
  restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult>;
}

function resolveRequestOptions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): { baseUrl: string; fetch?: typeof globalThis.fetch } {
  const baseUrl = rt.getState().daemonBaseUrl || rt.getClient().baseUrl || '';
  return fetchFn ? { baseUrl, fetch: fetchFn } : { baseUrl };
}

export function buildPartnerBundledActions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): PartnerBundledStoreActions {
  return {
    listBundledPartners(): Promise<BundledPartnerTemplateSummary[]> {
      return listBundledPartnersApi(resolveRequestOptions(rt, fetchFn));
    },
    async restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult> {
      const result = await restoreBundledPartnersApi(input, resolveRequestOptions(rt, fetchFn));
      rt.setState((prev) => ({
        ...prev,
        partners: [...result.partners],
        partnerSoulCache: {},
        partnerDetailsById: {},
      }));
      return result;
    },
  };
}
