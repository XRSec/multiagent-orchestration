/**
 * Purpose: Store actions for listing and restoring bundled built-in group templates and syncing partners/conversations.
 * Context: Keeps daemonStore.ts <= 500 lines while exposing GroupBundledStoreActions to RestoreBundledGroupsDialog.
 * Exports/Usage: Export GroupBundledStoreActions and buildGroupBundledActions for daemonStore.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../api/bundledGroupsClient.ts.
 */
import {
  listBundledGroups as listBundledGroupsApi,
  restoreBundledGroups as restoreBundledGroupsApi,
} from '../api/bundledGroupsClient.ts';
import type {
  BundledGroupTemplateSummary,
  RestoreBundledGroupsInput,
  RestoreBundledGroupsResult,
} from '../types/index.ts';
import { sortConversationsDescending } from './daemonState.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface GroupBundledStoreActions {
  listBundledGroups(): Promise<BundledGroupTemplateSummary[]>;
  restoreBundledGroups(input?: RestoreBundledGroupsInput): Promise<RestoreBundledGroupsResult>;
}

function resolveRequestOptions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): { baseUrl: string; fetch?: typeof globalThis.fetch } {
  const baseUrl = rt.getState().daemonBaseUrl || rt.getClient().baseUrl || '';
  return fetchFn ? { baseUrl, fetch: fetchFn } : { baseUrl };
}

export function buildGroupBundledActions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): GroupBundledStoreActions {
  return {
    listBundledGroups(): Promise<BundledGroupTemplateSummary[]> {
      return listBundledGroupsApi(resolveRequestOptions(rt, fetchFn));
    },
    async restoreBundledGroups(input?: RestoreBundledGroupsInput): Promise<RestoreBundledGroupsResult> {
      const result = await restoreBundledGroupsApi(input, resolveRequestOptions(rt, fetchFn));
      if (Array.isArray(result.conversations)) {
        const sorted = sortConversationsDescending([...result.conversations]);
        rt.setState((prev) => ({ ...prev, conversations: sorted }));
      }
      if (Array.isArray(result.restoredPartnerIds) && result.restoredPartnerIds.length > 0) {
        const partners = await rt.getClient().listPartners();
        rt.setState((prev) => ({
          ...prev,
          partners,
          partnerSoulCache: {},
          partnerDetailsById: {},
        }));
      }
      return result;
    },
  };
}
