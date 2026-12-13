/**
 * Purpose: Sticky Antigravity account resolution and external-session resume guard for scoped partner sessions.
 * Context: Ensures Pillar 3 session-to-account affinity across turns, idle releases, and daemon restarts without cross-account resume leaks.
 * Exports/Usage: Export resolveStickyPreferredAgyAccountId and shouldReusePersistedExternalSession from './agy-sticky-binding.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { AgyModelFallbackNotice, HarnessId } from '@multiagent/agent-bridge/contracts';
import type { AntigravityAccountSummary, PartnerScopeSessionRecord } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  filterCompatibleAccountsForModel,
  isPreferredAccountAllowedForModel,
  selectModelWeightedAccount,
} from '../engines/agy-account-allocation.ts';
import { resolvePreservedAgyModel } from '../engines/agy-model-preservation.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { isSmartRouteModelId } from '../engines/smart-route-resolver.ts';

export interface StickyAgyAccountInput {
  readonly explicitPreferred?: string;
  readonly forceFresh: boolean;
  readonly harness: HarnessId;
  readonly cachedAccountId?: string;
  readonly persisted?: PartnerScopeSessionRecord | null;
}

export function resolveStickyPreferredAgyAccountId(input: StickyAgyAccountInput): string | undefined {
  if (input.explicitPreferred) return input.explicitPreferred;
  if (input.forceFresh || input.harness !== 'agy') return undefined;
  if (input.cachedAccountId) return input.cachedAccountId;
  if (input.persisted?.harness === 'agy' && input.persisted.agyAccountId) {
    return input.persisted.agyAccountId;
  }
  return undefined;
}

export function shouldReusePersistedExternalSession(
  persisted: PartnerScopeSessionRecord | null | undefined,
  harness: HarnessId,
  resolvedAgyAccountId?: string,
): boolean {
  if (!persisted?.externalSessionId || persisted.harness !== harness) return false;
  if (
    harness === 'agy' &&
    persisted.agyAccountId &&
    resolvedAgyAccountId &&
    persisted.agyAccountId !== resolvedAgyAccountId
  ) {
    return false;
  }
  return true;
}

export function resolvePreservedScopeAgyModel(input: {
  readonly harness: HarnessId;
  readonly rawModel: string | undefined;
  readonly previousModelId?: string;
  readonly engineService?: EngineService;
}): { readonly effectiveModel?: string; readonly fallbackNotice?: AgyModelFallbackNotice } {
  if (input.harness !== 'agy') return { effectiveModel: input.rawModel };
  if (input.rawModel && isSmartRouteModelId(input.rawModel)) {
    return { effectiveModel: input.rawModel };
  }
  if (input.rawModel && !isModelValidForHarness(input.rawModel, 'agy')) {
    return { effectiveModel: input.rawModel };
  }
  const preserved = resolvePreservedAgyModel({
    requestedModelId: input.rawModel,
    previousModelId: input.previousModelId,
    catalogModels: input.engineService?.getCachedModelsCatalog?.().models,
    disabledModelIds: input.engineService?.configStore?.getConfig?.().agyDisabledModelIds,
  });
  return {
    effectiveModel: preserved.effectiveModelId ?? input.rawModel,
    ...(preserved.fallbackNotice ? { fallbackNotice: preserved.fallbackNotice } : {}),
  };
}

export interface StickyAgyAccountCompatibility {
  readonly stickyAccountId?: string;
  readonly compatible: boolean;
  readonly reason?: 'not_ready' | 'model_disallowed';
  readonly readyAccounts?: readonly AntigravityAccountSummary[];
  readonly defaultAccountId?: string | null;
}

function readAgyAccountsSnapshot(
  engineService?: EngineService,
): { readonly accounts: readonly AntigravityAccountSummary[]; readonly defaultAccountId: string | null } | null {
  const snapshot = engineService?.getAgyAccountsSnapshot?.() ?? engineService?.agyAccountPool?.getSnapshot?.();
  if (snapshot && Array.isArray(snapshot.accounts)) {
    return { accounts: snapshot.accounts, defaultAccountId: snapshot.defaultAccountId ?? null };
  }
  const listed = engineService?.agyAccountPool?.listAccounts?.();
  if (Array.isArray(listed)) {
    const defaultItem = listed.find((a) => a.isDefault);
    return { accounts: listed, defaultAccountId: defaultItem?.id ?? null };
  }
  return null;
}

export function evaluateStickyAgyAccountCompatibility(input: {
  readonly harness: HarnessId;
  readonly stickyAccountId?: string;
  readonly effectiveModel?: string;
  readonly engineService?: EngineService;
}): StickyAgyAccountCompatibility {
  if (input.harness !== 'agy' || !input.stickyAccountId) {
    return { stickyAccountId: input.stickyAccountId, compatible: true };
  }
  const snapshot = readAgyAccountsSnapshot(input.engineService);
  if (!snapshot) {
    return { stickyAccountId: input.stickyAccountId, compatible: true };
  }
  const readyAccounts = snapshot.accounts.filter((a) => a.status === 'ready');
  const stickyRecord = snapshot.accounts.find((a) => a.id === input.stickyAccountId);
  if (!stickyRecord || stickyRecord.status !== 'ready') {
    return {
      stickyAccountId: input.stickyAccountId,
      compatible: false,
      reason: 'not_ready',
      readyAccounts,
      defaultAccountId: snapshot.defaultAccountId,
    };
  }
  if (!isPreferredAccountAllowedForModel(stickyRecord, readyAccounts, input.effectiveModel)) {
    return {
      stickyAccountId: input.stickyAccountId,
      compatible: false,
      reason: 'model_disallowed',
      readyAccounts,
      defaultAccountId: snapshot.defaultAccountId,
    };
  }
  return {
    stickyAccountId: input.stickyAccountId,
    compatible: true,
    readyAccounts,
    defaultAccountId: snapshot.defaultAccountId,
  };
}

export function selectCompatibleFallbackAgyAccountId(input: {
  readonly readyAccounts: readonly AntigravityAccountSummary[];
  readonly defaultAccountId?: string | null;
  readonly effectiveModel?: string;
}): string | undefined {
  const compatible = filterCompatibleAccountsForModel(input.readyAccounts, input.effectiveModel);
  if (compatible.length === 0) return undefined;
  const activeLeasesByAccount = new Map<string, number>(
    input.readyAccounts.map((a) => [a.id, a.activeLeases ?? 0]),
  );
  const picked = selectModelWeightedAccount({
    eligible: compatible,
    modelId: input.effectiveModel,
    activeLeasesByAccount,
    assignedCountsByAccount: new Map(),
    defaultAccountId: input.defaultAccountId ?? null,
  });
  return picked?.id;
}

export function isPooledAgyAccountCompatibleWithModel(
  pooled: { readonly harness: HarnessId; readonly agyAccountId?: string },
  modelId: string | undefined,
  engineService?: EngineService,
): boolean {
  if (pooled.harness !== 'agy' || !pooled.agyAccountId || !modelId) return true;
  return evaluateStickyAgyAccountCompatibility({
    harness: pooled.harness,
    stickyAccountId: pooled.agyAccountId,
    effectiveModel: modelId,
    engineService,
  }).compatible;
}

export function clearPersistedStickyAgyBinding(
  store: DaemonSqliteStore,
  conversationId: string,
  partnerId: string,
  harness: HarnessId,
  threadId?: string | null,
): void {
  const now = new Date().toISOString();
  if (threadId !== undefined) {
    store.db
      .prepare(
        `UPDATE partner_thread_sessions
         SET external_session_id = NULL, agy_account_id = NULL, harness = ?, updated_at = ?
         WHERE conversation_id = ? AND partner_id = ? AND COALESCE(thread_id, '') = COALESCE(?, '')`,
      )
      .run(harness, now, conversationId, partnerId, threadId);
    return;
  }
  store.db
    .prepare(
      `UPDATE partner_thread_sessions
       SET external_session_id = NULL, agy_account_id = NULL, harness = ?, updated_at = ?
       WHERE conversation_id = ? AND partner_id = ?`,
    )
    .run(harness, now, conversationId, partnerId);
}
