/**
 * Purpose: Pure override helpers and daemonStore mutation executors for Partner Models & Passive Models in Smart Routes.
 * Context: Extracted from SmartRoutesPassiveControls.tsx to keep both modules concise and well under 500 lines.
 * Exports/Usage: Export hasExplicitPassiveOverride, hasPersistedPartnerOverride, buildPartnerResetOverrideInput, buildPartnerPassiveUpdateInput, FallbackDefaultsState, and executeSave / executeReset helpers.
 * Prerequisites: ../../i18n/index.ts, ../../store/daemonStore.ts, ../../types/index.ts, ./smartRoutesModel.ts.
 */
import type { Dispatch, SetStateAction } from 'react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  mergePassiveModelsConfig,
  type PartnerDetailRecord,
  type PassiveModelsConfig,
  type RegisteredPartnerRecord,
  type UpsertPartnerInput,
} from '../../types/index.ts';
import type { UnifiedModelSelectionPatch } from '../model-selector/UnifiedModelSelector.tsx';
import { buildPartnerModelUpdateInput } from './smartRoutesModel.ts';

export interface FallbackDefaultsState {
  readonly defaultStartupModel?: string | null;
  readonly defaultAuxModel?: string | null;
  readonly defaultPassiveModels?: PassiveModelsConfig | null;
}

function normalizePassivePayload(next: PassiveModelsConfig | null | undefined): PassiveModelsConfig | null {
  if (!next) return null;
  const agy = next.agy ?? undefined;
  const claude = next['claude-code']?.trim() || undefined;
  if (!agy && !claude) return null;
  return { ...(agy ? { agy } : {}), ...(claude ? { 'claude-code': claude } : {}) };
}

export function hasExplicitPassiveOverride(passive: PassiveModelsConfig | null | undefined): boolean {
  return Boolean(passive?.agy?.trim() || passive?.['claude-code']?.trim());
}

export function hasPersistedPartnerOverride(
  partner: RegisteredPartnerRecord,
  detail?: PartnerDetailRecord,
): boolean {
  const activeRaw = detail
    ? detail.manifest.defaultModel
    : (partner.defaultModel !== undefined ? partner.defaultModel : partner.model);
  const passive = detail?.manifest.passiveModels ?? partner.passiveModels;
  const tier = detail?.manifest.modelTier ?? partner.modelTier;
  const fallbacks = detail?.manifest.fallbackModels ?? partner.fallbackModels ?? [];
  return (
    Boolean(activeRaw?.trim()) ||
    hasExplicitPassiveOverride(passive) ||
    tier !== 'inherit' ||
    fallbacks.length > 0
  );
}

export function buildPartnerResetOverrideInput(detail: PartnerDetailRecord): UpsertPartnerInput {
  return {
    ...buildPartnerModelUpdateInput(detail, {
      engine: detail.defaultHarness,
      modelId: null,
      effortLevel: detail.manifest.defaultEffort ?? 'high',
      ultracode: false,
    }),
    modelTier: 'inherit',
    fallbackModels: [],
    passiveModels: null,
  };
}

export function buildPartnerPassiveUpdateInput(
  detail: PartnerDetailRecord,
  nextPassiveModels: PassiveModelsConfig | null,
): UpsertPartnerInput {
  const m = detail.manifest;
  return {
    id: detail.id,
    name: m.name,
    description: m.description,
    defaultHarness: detail.defaultHarness,
    modelTier: m.modelTier,
    ...(m.harnessModels ? { harnessModels: { ...m.harnessModels } } : {}),
    passiveModels: normalizePassivePayload(nextPassiveModels),
    nativeTools: [...m.nativeTools],
    soulMarkdown: detail.soulMarkdown,
    mcpConfig: { servers: { ...detail.mcpConfig.servers } },
    skills: [...m.skills],
    ...(m.tags ? { tags: [...m.tags] } : {}),
    ...(m.mainAgent !== undefined ? { mainAgent: m.mainAgent } : {}),
    ...(m.subagent !== undefined ? { subagent: m.subagent } : {}),
    defaultModel: m.defaultModel ?? null,
    defaultEffort: m.defaultEffort ?? null,
    ...(m.ultracode !== undefined ? { ultracode: m.ultracode } : {}),
    ...(m.fallbackModels ? { fallbackModels: [...m.fallbackModels] } : {}),
    ...(m.defaultPermissionMode ? { defaultPermissionMode: m.defaultPermissionMode } : {}),
    ...(m.skillGrants ? { skillGrants: m.skillGrants } : {}),
    ...(m.delegatesTo ? { delegatesTo: [...m.delegatesTo] } : {}),
  };
}

export async function executeSaveDefaultSlot(
  slot: 'startup' | 'aux',
  patch: UnifiedModelSelectionPatch,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  const payload = slot === 'startup' ? { defaultStartupModel: patch.modelId } : { defaultAuxModel: patch.modelId };
  try {
    await daemonStore.saveSettings(payload);
    setFallbackDefaults((prev) => ({ ...prev, ...payload }));
    const okMsg = slot === 'startup'
      ? i18n.t(patch.modelId ? 'providers:routes.passive.updatedStartup' : 'providers:routes.passive.resetStartup')
      : i18n.t(patch.modelId ? 'providers:routes.passive.updatedAux' : 'providers:routes.passive.resetAux');
    onFeedback?.(okMsg);
  } catch (err) {
    onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.passive.saveDefaultFailed'));
  }
}

export async function executeSaveDefaultPassive(
  currentPassive: PassiveModelsConfig | null,
  patch: PassiveModelsConfig,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  const nextPassive = mergePassiveModelsConfig(currentPassive, patch);
  try {
    await daemonStore.saveSettings({ defaultPassiveModels: nextPassive });
    setFallbackDefaults((prev) => ({ ...prev, defaultPassiveModels: nextPassive }));
    onFeedback?.(i18n.t('providers:routes.passive.updatedDefaultPassive'));
  } catch (err) {
    onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.passive.saveDefaultPassiveFailed'));
  }
}

export async function executeSavePartnerOverride(
  partner: RegisteredPartnerRecord,
  displayName: string,
  patch: UnifiedModelSelectionPatch,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  try {
    const detail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!detail) throw new Error(i18n.t('providers:routes.passive.partnerDetailMissing', { name: displayName }));
    const nextInput = {
      ...buildPartnerModelUpdateInput(detail, patch),
      ...(detail.manifest.passiveModels ? { passiveModels: { ...detail.manifest.passiveModels } } : {}),
    };
    await daemonStore.savePartner('edit', nextInput, partner.partnerId);
    onFeedback?.(
      i18n.t(
        patch.modelId ? 'providers:routes.passive.updatedPartnerActive' : 'providers:routes.passive.resetPartnerActive',
        { name: displayName },
      ),
    );
  } catch (err) {
    onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.passive.updatePartnerActiveFailed', { name: displayName }));
  }
}

export async function executeSavePartnerPassive(
  partner: RegisteredPartnerRecord,
  displayName: string,
  patch: PassiveModelsConfig,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  try {
    const detail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!detail) throw new Error(i18n.t('providers:routes.passive.partnerDetailMissing', { name: displayName }));
    const nextPassive = mergePassiveModelsConfig(detail.manifest.passiveModels, patch);
    await daemonStore.savePartner('edit', buildPartnerPassiveUpdateInput(detail, nextPassive), partner.partnerId);
    onFeedback?.(i18n.t('providers:routes.passive.updatedPartnerPassive', { name: displayName }));
  } catch (err) {
    onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.passive.updatePartnerPassiveFailed', { name: displayName }));
  }
}

export async function executeResetPartnerOverride(
  partner: RegisteredPartnerRecord,
  displayName: string,
  detail: PartnerDetailRecord | undefined,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  if (!hasPersistedPartnerOverride(partner, detail)) {
    onFeedback?.(i18n.t('providers:routes.passive.cancelledOverride', { name: displayName }));
    return;
  }
  try {
    const freshDetail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!freshDetail) throw new Error(i18n.t('providers:routes.passive.partnerDetailMissing', { name: displayName }));
    await daemonStore.savePartner('edit', buildPartnerResetOverrideInput(freshDetail), partner.partnerId);
    onFeedback?.(i18n.t('providers:routes.passive.resetPartnerDone', { name: displayName }));
  } catch (err) {
    onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.passive.resetPartnerFailed', { name: displayName }));
  }
}
