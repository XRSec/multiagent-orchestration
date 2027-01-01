/**
 * Purpose: Hooks and helper sub-components extracted from SmartRoutesDefaultsSection.tsx.
 * Context: Keeps SmartRoutesDefaultsSection.tsx well under 500 lines while using react-i18next 'providers' namespace.
 * Exports/Usage: Export resolveAuxSummaryLabel, useSettingsModelDefaults, useDefaultModelMutations, usePartnerOverrideMutations, partitionPartnersForOverrides, useFocusNavigatedPartner, DefaultModelAssignmentRow, PartnersOverrideEmptyRow.
 * Prerequisites: React 19, react-i18next, ../../store/daemonStore.ts, ../../types/index.ts, ./SmartRoutesPassiveControls.tsx.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractSmartRouteId,
  normalizeWorkbenchSettings,
  type CatalogModelEntry,
  type HarnessId,
  type PartnerDetailRecord,
  type PassiveModelsConfig,
  type RegisteredPartnerRecord,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { UnifiedModelSelector, type UnifiedModelSelectionPatch } from '../model-selector/UnifiedModelSelector.tsx';
import { consumeSmartRoutesFocusPartnerId, subscribeProviderNavTarget } from './providerNavTarget.ts';
import {
  AddPartnerOverridePicker,
  executeResetPartnerOverride,
  executeSaveDefaultPassive,
  executeSaveDefaultSlot,
  executeSavePartnerOverride,
  executeSavePartnerPassive,
  hasPersistedPartnerOverride,
  type DefaultModelSlot,
  type FallbackDefaultsState,
} from './SmartRoutesPassiveControls.tsx';

export interface DefaultModelAssignmentRowProps {
  readonly title: string;
  readonly description: string;
  readonly engine: HarnessId;
  readonly modelId: string | null;
  readonly inheritLabel: string;
  readonly saving: boolean;
  readonly onSelect: (patch: UnifiedModelSelectionPatch) => void;
}

export function resolveModelSlotSummaryLabel(
  modelId: string | null | undefined,
  fallbackLabel: string,
  smartRoutes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
): string {
  const clean = modelId?.trim();
  if (!clean) return fallbackLabel;
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const route = smartRoutes.find((r) => r.id === routeId);
    return `✨ ${route?.name.trim() || routeId}`;
  }
  return catalog.find((m) => m.id === clean)?.name.trim() || clean;
}

export function resolveAuxSummaryLabel(
  auxModel: string | null,
  smartRoutes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
): string {
  return resolveModelSlotSummaryLabel(auxModel, i18n.t('providers:routes.defaults.followDefault'), smartRoutes, catalog);
}

export function useSettingsModelDefaults() {
  const settings = useDaemonStore((s) => s.settings);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [fallbackDefaults, setFallbackDefaults] = useState<FallbackDefaultsState>({});

  useEffect(() => {
    if (settings.updatedAt) return;
    let alive = true;
    void fetch(`${daemonBaseUrl}/api/settings`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { ok?: boolean; data?: unknown } | null) => {
        if (!alive || !body?.ok || !body.data) return;
        const n = normalizeWorkbenchSettings(body.data);
        setFallbackDefaults({
          defaultStartupModel: n.defaultStartupModel ?? null,
          defaultAuxModel: n.defaultAuxModel ?? null,
          defaultCompanionModel: n.defaultCompanionModel ?? null,
          defaultMemoryCurationModel: n.defaultMemoryCurationModel ?? null,
          defaultPassiveModels: n.defaultPassiveModels ?? null,
        });
      })
      .catch(() => null);
    return () => { alive = false; };
  }, [daemonBaseUrl, settings.updatedAt]);

  const useStore = Boolean(settings.updatedAt);
  const pick = (storeVal: string | null | undefined, fbVal: string | null | undefined) =>
    useStore ? (storeVal ?? null) : (fbVal ?? storeVal ?? null);
  return {
    defaultHarness: settings.defaultHarness,
    startupModel: pick(settings.defaultStartupModel, fallbackDefaults.defaultStartupModel),
    auxModel: pick(settings.defaultAuxModel, fallbackDefaults.defaultAuxModel),
    companionModel: pick(settings.defaultCompanionModel, fallbackDefaults.defaultCompanionModel),
    memoryCurationModel: pick(settings.defaultMemoryCurationModel, fallbackDefaults.defaultMemoryCurationModel),
    passiveModels: useStore ? (settings.defaultPassiveModels ?? null) : (fallbackDefaults.defaultPassiveModels ?? settings.defaultPassiveModels ?? null),
    setFallbackDefaults,
  };
}

export function DefaultModelAssignmentRow({
  title, description, engine, modelId, inheritLabel, saving, onSelect,
}: DefaultModelAssignmentRowProps) {
  return (
    <div className="mbot-sr-default-row">
      <div className="mbot-sr-default-row__left">
        <div className="mbot-sr-default-row__info">
          <span className="mbot-sr-default-row__title">{title}</span>
          <span className="mbot-sr-default-row__desc">{description}</span>
        </div>
      </div>
      <div className="mbot-sr-default-row__control">
        <UnifiedModelSelector
          engine={engine} engineFilter="all" modelId={modelId} allowNull compact align="right" placement="bottom"
          disabled={saving} inheritTriggerLabel={inheritLabel} inheritOptionLabel={inheritLabel} onChange={onSelect}
        />
      </div>
    </div>
  );
}

export function PartnersOverrideEmptyRow({
  partners, unoverriddenPartners, onAddOverride,
}: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly unoverriddenPartners: readonly RegisteredPartnerRecord[];
  readonly onAddOverride: (partnerId: string) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-default-row">
      <div className="mbot-sr-default-row__left">
        <div className="mbot-sr-default-row__info">
          <span className="mbot-sr-default-row__title">{t('routes.defaults.overrideSingleTitle')}</span>
          <span className="mbot-sr-default-row__desc">
            {partners.length === 0 ? t('routes.defaults.noRegisteredPartners') : t('routes.defaults.allFollowDefault')}
          </span>
        </div>
      </div>
      <div className="mbot-sr-default-row__control">
        <AddPartnerOverridePicker partners={partners} unoverriddenPartners={unoverriddenPartners} onAddOverride={onAddOverride} />
      </div>
    </div>
  );
}

export function useDefaultModelMutations(
  passiveModels: PassiveModelsConfig | null,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
) {
  const [savingKey, setSavingKey] = useState<DefaultModelSlot | 'passive' | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refreshModelsAndRoutes = async (): Promise<void> => {
    setRefreshing(true);
    onError?.(null);
    try {
      await Promise.all([daemonStore.refreshModelsCatalog(true), daemonStore.refreshSmartRoutes()]);
      onFeedback?.(i18n.t('providers:routes.defaults.refreshedModelsAndRoutes'));
    } catch (err) {
      onError?.(err instanceof Error ? err.message : i18n.t('providers:routes.defaults.refreshFailed'));
    } finally {
      setRefreshing(false);
    }
  };

  const saveDefaultSlot = async (slot: DefaultModelSlot, patch: UnifiedModelSelectionPatch): Promise<void> => {
    setSavingKey(slot);
    onError?.(null);
    await executeSaveDefaultSlot(slot, patch, setFallbackDefaults, onFeedback, onError);
    setSavingKey(null);
  };

  const saveDefaultPassive = async (patch: PassiveModelsConfig): Promise<void> => {
    setSavingKey('passive');
    onError?.(null);
    await executeSaveDefaultPassive(passiveModels, patch, setFallbackDefaults, onFeedback, onError);
    setSavingKey(null);
  };

  return { savingKey, refreshing, refreshModelsAndRoutes, saveDefaultSlot, saveDefaultPassive };
}

export function usePartnerOverrideMutations(
  partnerDetailsById: Readonly<Record<string, PartnerDetailRecord>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
) {
  const [savingPartnerId, setSavingPartnerId] = useState<string | null>(null);
  const [addedOverrideIds, setAddedOverrideIds] = useState<readonly string[]>([]);

  const addOverrideId = (partnerId: string): void => {
    setAddedOverrideIds((prev) => (prev.includes(partnerId) ? prev : [...prev, partnerId]));
  };

  const savePartnerOverride = async (p: RegisteredPartnerRecord, name: string, patch: UnifiedModelSelectionPatch): Promise<void> => {
    setSavingPartnerId(p.partnerId);
    onError?.(null);
    await executeSavePartnerOverride(p, name, patch, onFeedback, onError);
    setSavingPartnerId(null);
  };

  const savePartnerPassive = async (p: RegisteredPartnerRecord, name: string, patch: PassiveModelsConfig): Promise<void> => {
    setSavingPartnerId(p.partnerId);
    onError?.(null);
    await executeSavePartnerPassive(p, name, patch, onFeedback, onError);
    setSavingPartnerId(null);
  };

  const resetPartnerOverride = async (p: RegisteredPartnerRecord, name: string): Promise<void> => {
    setSavingPartnerId(p.partnerId);
    onError?.(null);
    setAddedOverrideIds((prev) => prev.filter((id) => id !== p.partnerId));
    await executeResetPartnerOverride(p, name, partnerDetailsById[p.partnerId], onFeedback, onError);
    setSavingPartnerId(null);
  };

  return { savingPartnerId, addedOverrideIds, addOverrideId, savePartnerOverride, savePartnerPassive, resetPartnerOverride };
}

export function partitionPartnersForOverrides(
  partners: readonly RegisteredPartnerRecord[],
  partnerDetailsById: Readonly<Record<string, PartnerDetailRecord>>,
  addedOverrideIds: readonly string[],
) {
  const addedSet = new Set(addedOverrideIds);
  const overridden: RegisteredPartnerRecord[] = [];
  const unoverridden: RegisteredPartnerRecord[] = [];
  for (const p of partners) {
    if (addedSet.has(p.partnerId) || hasPersistedPartnerOverride(p, partnerDetailsById[p.partnerId])) {
      overridden.push(p);
    } else {
      unoverridden.push(p);
    }
  }
  return { overriddenPartners: overridden, unoverriddenPartners: unoverridden };
}

export function useFocusNavigatedPartner(): void {
  useEffect(() => {
    const focus = (): void => {
      const targetId = consumeSmartRoutesFocusPartnerId();
      if (!targetId || typeof document === 'undefined') return;
      const el = document.querySelector(`[data-partner-override-id="${targetId}"]`) ?? document.querySelector('[data-partner-overrides-card="true"]');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    focus();
    return subscribeProviderNavTarget(focus);
  }, []);
}
