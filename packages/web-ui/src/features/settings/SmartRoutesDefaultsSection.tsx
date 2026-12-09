/**
 * Purpose: Cindy-style「伙伴的模型」section with「默认模型」(plus collapsible aux/passive defaults) and「单独设置的伙伴」override picker.
 * Context: Rendered directly beneath the routes list in SmartRoutesDetailPane; persists via daemonStore.saveSettings and fetchPartnerDetail+savePartner.
 * Exports/Usage: Export SmartRoutesDefaultsSection and SmartRoutesDefaultsSectionProps from './SmartRoutesDefaultsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../model-selector/UnifiedModelSelector.tsx, ./SmartRoutesPassiveControls.tsx.
 */
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractSmartRouteId,
  normalizeWorkbenchSettings,
  type CatalogModelEntry,
  type HarnessId,
  type ModelTier,
  type PartnerDetailRecord,
  type PassiveModelsConfig,
  type RegisteredPartnerRecord,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { UnifiedModelSelector, type UnifiedModelSelectionPatch } from '../model-selector/UnifiedModelSelector.tsx';
import { isDefaultPartnerId } from '../partners/partnerEditorModel.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { getPartnerDisplayName, getPartnerInitial } from '../sidebar/sidebarSelectors.ts';
import { formatPassiveSummary, isClaudeHarnessAvailable } from './providerAvailability.ts';
import { resolveEffectivePartnerModelDisplay } from './smartRoutesModel.ts';
import { consumeSmartRoutesFocusPartnerId, subscribeProviderNavTarget } from './providerNavTarget.ts';
import {
  AddPartnerOverridePicker,
  DefaultPassiveModelsRow,
  PartnerPassiveModelsBar,
  executeResetPartnerOverride,
  executeSaveDefaultPassive,
  executeSaveDefaultSlot,
  executeSavePartnerOverride,
  executeSavePartnerPassive,
  hasPersistedPartnerOverride,
  type FallbackDefaultsState,
} from './SmartRoutesPassiveControls.tsx';

export interface SmartRoutesDefaultsSectionProps {
  readonly onFeedback?: (message: string) => void;
  readonly onError?: (message: string | null) => void;
}

interface DefaultModelAssignmentRowProps {
  readonly title: string;
  readonly description: string;
  readonly engine: HarnessId;
  readonly modelId: string | null;
  readonly inheritLabel: string;
  readonly saving: boolean;
  readonly onSelect: (patch: UnifiedModelSelectionPatch) => void;
}

interface DefaultModelsCardProps {
  readonly defaultHarness: HarnessId;
  readonly startupModel: string | null;
  readonly auxModel: string | null;
  readonly passiveModels: PassiveModelsConfig | null;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly savingKey: 'startup' | 'aux' | 'passive' | null;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly onSaveStartup: (patch: UnifiedModelSelectionPatch) => void;
  readonly onSaveAux: (patch: UnifiedModelSelectionPatch) => void;
  readonly onSavePassive: (patch: PassiveModelsConfig) => void;
}

interface PartnerOverrideRowProps {
  readonly partner: RegisteredPartnerRecord;
  readonly partnerPassiveModels: PassiveModelsConfig | null | undefined;
  readonly displayName: string;
  readonly startupModel: string | null;
  readonly globalDefaultPassive: PassiveModelsConfig | null;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly saving: boolean;
  readonly onSelectActive: (patch: UnifiedModelSelectionPatch) => void;
  readonly onChangePassiveAgy: (tier: ModelTier | null) => void;
  readonly onChangePassiveClaude: (modelId: string | null) => void;
  readonly onReset: () => void;
}

interface PartnersOverrideCardProps {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly overriddenPartners: readonly RegisteredPartnerRecord[];
  readonly unoverriddenPartners: readonly RegisteredPartnerRecord[];
  readonly partnerDetailsById: Readonly<Record<string, PartnerDetailRecord>>;
  readonly startupModel: string | null;
  readonly globalDefaultPassive: PassiveModelsConfig | null;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly savingPartnerId: string | null;
  readonly onAddOverride: (partnerId: string) => void;
  readonly onSelectPartnerActive: (p: RegisteredPartnerRecord, name: string, patch: UnifiedModelSelectionPatch) => void;
  readonly onSavePartnerPassive: (p: RegisteredPartnerRecord, name: string, patch: PassiveModelsConfig) => void;
  readonly onResetPartner: (p: RegisteredPartnerRecord, name: string) => void;
}

function resolveAuxSummaryLabel(
  auxModel: string | null,
  smartRoutes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
): string {
  const clean = auxModel?.trim();
  if (!clean) return '跟随默认';
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const route = smartRoutes.find((r) => r.id === routeId);
    return `✨ ${route?.name.trim() || routeId}`;
  }
  return catalog.find((m) => m.id === clean)?.name.trim() || clean;
}

function useSettingsModelDefaults() {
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
        setFallbackDefaults({ defaultStartupModel: n.defaultStartupModel ?? null, defaultAuxModel: n.defaultAuxModel ?? null, defaultPassiveModels: n.defaultPassiveModels ?? null });
      })
      .catch(() => null);
    return () => { alive = false; };
  }, [daemonBaseUrl, settings.updatedAt]);

  const useStore = Boolean(settings.updatedAt);
  return {
    defaultHarness: settings.defaultHarness,
    startupModel: useStore ? (settings.defaultStartupModel ?? null) : (fallbackDefaults.defaultStartupModel ?? settings.defaultStartupModel ?? null),
    auxModel: useStore ? (settings.defaultAuxModel ?? null) : (fallbackDefaults.defaultAuxModel ?? settings.defaultAuxModel ?? null),
    passiveModels: useStore ? (settings.defaultPassiveModels ?? null) : (fallbackDefaults.defaultPassiveModels ?? settings.defaultPassiveModels ?? null),
    setFallbackDefaults,
  };
}

function DefaultModelAssignmentRow({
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

function AdvancedDefaultsCollapse({
  defaultHarness, auxModel, passiveModels, smartRoutes, catalog, claudeAvailable, savingKey, onSaveAux, onSavePassive,
}: Pick<DefaultModelsCardProps, 'defaultHarness' | 'auxModel' | 'passiveModels' | 'smartRoutes' | 'catalog' | 'claudeAvailable' | 'savingKey' | 'onSaveAux' | 'onSavePassive'>) {
  const [expanded, setExpanded] = useState(false);
  const auxSummary = resolveAuxSummaryLabel(auxModel, smartRoutes, catalog);
  const passiveSummary = formatPassiveSummary(passiveModels, claudeAvailable);

  return (
    <div className="mbot-sr-sub-section">
      <button type="button" className="mbot-sr-sub-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <span className="mbot-sr-sub-toggle__label">辅助模型与默认被动模型</span>
        <span className="mbot-sr-sub-toggle__right">
          <span className="mbot-sr-sub-toggle__summary">{`辅助: ${auxSummary} · 被动: ${passiveSummary}`}</span>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>
      {expanded ? (
        <div className="mbot-sr-sub-body">
          <DefaultModelAssignmentRow
            title="辅助模型" description="后台清洗、摘要与轻量辅助任务使用" engine={defaultHarness}
            modelId={auxModel} inheritLabel="跟随默认模型" saving={savingKey === 'aux'} onSelect={onSaveAux}
          />
          <DefaultPassiveModelsRow
            passiveModels={passiveModels} catalog={catalog} saving={savingKey === 'passive'} showClaude={claudeAvailable}
            onChangeAgy={(agy) => onSavePassive({ agy })} onChangeClaude={(claude) => onSavePassive({ 'claude-code': claude })}
          />
        </div>
      ) : null}
    </div>
  );
}

function DefaultModelsCard(props: DefaultModelsCardProps) {
  const { defaultHarness, startupModel, savingKey, refreshing, onRefresh, onSaveStartup } = props;
  return (
    <section className="mbot-sr-card mbot-sr-card--flush" aria-label="默认模型">
      <div className="mbot-sr-default-row mbot-sr-default-row--primary">
        <div className="mbot-sr-default-row__left">
          <div className="mbot-sr-default-row__info">
            <span className="mbot-sr-default-row__title">默认模型</span>
            <span className="mbot-sr-default-row__desc">伙伴默认都用它，新建的和从别的电脑接过来的伙伴也用它。</span>
          </div>
        </div>
        <div className="mbot-sr-default-row__control">
          <button
            type="button" className="mbot-sr-refresh-btn" aria-label="刷新可用模型与智能路由"
            title="刷新可用模型与智能路由" disabled={refreshing} onClick={onRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'mbot-sr-spin' : undefined} />
          </button>
          <UnifiedModelSelector
            engine={defaultHarness} engineFilter="all" modelId={startupModel} allowNull compact align="right"
            placement="bottom" disabled={savingKey === 'startup'} inheritTriggerLabel="跟随系统默认"
            inheritOptionLabel="跟随系统默认" onChange={onSaveStartup}
          />
        </div>
      </div>
      <AdvancedDefaultsCollapse {...props} />
    </section>
  );
}

function PartnerOverrideRow(props: PartnerOverrideRowProps) {
  const {
    partner, partnerPassiveModels, globalDefaultPassive, displayName, startupModel,
    smartRoutes, catalog, claudeAvailable, saving, onSelectActive, onChangePassiveAgy, onChangePassiveClaude, onReset,
  } = props;
  const isDefault = isDefaultPartnerId(partner.partnerId);
  const effective = resolveEffectivePartnerModelDisplay(partner, startupModel, smartRoutes, catalog);
  const avatarClass = `mbot-sr-partner-avatar${isDefault ? ' mbot-sr-partner-avatar--default' : ''}`;
  const isDisabled = Boolean(partner.readOnly) || saving;

  return (
    <div className="mbot-sr-partner-row" data-partner-override-id={partner.partnerId}>
      <div className="mbot-sr-partner-row__main">
        <div className="mbot-sr-default-row__left">
          <span className={avatarClass} aria-hidden="true">{getPartnerInitial(displayName)}</span>
          <div className="mbot-sr-default-row__info">
            <div className="mbot-sr-default-row__title-line">
              <span className="mbot-sr-default-row__title">{displayName}</span>
              {isDefault ? <Badge tone="accent" size="xs">默认</Badge> : null}
              {partner.readOnly ? <Badge tone="outline" size="xs">只读</Badge> : null}
            </div>
            <span className="mbot-sr-default-row__desc" title={effective.hint}>{effective.hint}</span>
          </div>
        </div>
        <div className="mbot-sr-default-row__control">
          <UnifiedModelSelector
            engine={partner.defaultHarness} engineFilter="all" modelId={effective.modelId}
            effortLevel={partner.defaultEffort ?? null} ultracode={Boolean(partner.ultracode)}
            allowNull compact align="right" placement="top" disabled={isDisabled}
            inheritTriggerLabel="跟随默认模型" inheritOptionLabel="跟随默认模型" onChange={onSelectActive}
          />
          {!partner.readOnly ? (
            <button type="button" className="mbot-sr-reset-btn" title={`将「${displayName}」恢复为默认模型`} disabled={saving} onClick={onReset}>
              <RotateCcw size={12} /><span>恢复默认</span>
            </button>
          ) : null}
        </div>
      </div>
      <PartnerPassiveModelsBar
        partnerName={displayName} passiveModels={partnerPassiveModels} globalDefaultPassive={globalDefaultPassive}
        catalog={catalog} disabled={isDisabled} showClaude={claudeAvailable} onChangeAgy={onChangePassiveAgy} onChangeClaude={onChangePassiveClaude}
      />
    </div>
  );
}

function PartnersOverrideEmptyRow({
  partners, unoverriddenPartners, onAddOverride,
}: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly unoverriddenPartners: readonly RegisteredPartnerRecord[];
  readonly onAddOverride: (partnerId: string) => void;
}) {
  return (
    <div className="mbot-sr-default-row">
      <div className="mbot-sr-default-row__left">
        <div className="mbot-sr-default-row__info">
          <span className="mbot-sr-default-row__title">为一位伙伴单独设置</span>
          <span className="mbot-sr-default-row__desc">
            {partners.length === 0 ? '暂无已注册伙伴，创建或同步伙伴后即可单独设置。' : '现在所有伙伴都用默认模型。'}
          </span>
        </div>
      </div>
      <div className="mbot-sr-default-row__control">
        <AddPartnerOverridePicker partners={partners} unoverriddenPartners={unoverriddenPartners} onAddOverride={onAddOverride} />
      </div>
    </div>
  );
}

function PartnersOverrideCard(props: PartnersOverrideCardProps) {
  const {
    partners, overriddenPartners, unoverriddenPartners, partnerDetailsById, startupModel, globalDefaultPassive,
    smartRoutes, catalog, claudeAvailable, savingPartnerId, onAddOverride, onSelectPartnerActive, onSavePartnerPassive, onResetPartner,
  } = props;

  return (
    <div className="mbot-sr-overrides-block">
      <h5 className="mbot-sr-subhead">单独设置的伙伴</h5>
      <section className="mbot-sr-card mbot-sr-card--flush" aria-label="单独设置的伙伴">
        {overriddenPartners.length === 0 ? (
          <PartnersOverrideEmptyRow partners={partners} unoverriddenPartners={unoverriddenPartners} onAddOverride={onAddOverride} />
        ) : (
          <div className="mbot-sr-override-list" role="list">
            {overriddenPartners.map((partner) => {
              const displayName = getPartnerDisplayName(partner.partnerId, partners);
              const passive = partnerDetailsById[partner.partnerId]?.manifest.passiveModels ?? partner.passiveModels;
              return (
                <PartnerOverrideRow
                  key={partner.partnerId} partner={partner} partnerPassiveModels={passive} globalDefaultPassive={globalDefaultPassive}
                  displayName={displayName} startupModel={startupModel} smartRoutes={smartRoutes} catalog={catalog}
                  claudeAvailable={claudeAvailable} saving={savingPartnerId === partner.partnerId}
                  onSelectActive={(patch) => onSelectPartnerActive(partner, displayName, patch)}
                  onChangePassiveAgy={(agy) => onSavePartnerPassive(partner, displayName, { agy })}
                  onChangePassiveClaude={(claude) => onSavePartnerPassive(partner, displayName, { 'claude-code': claude })}
                  onReset={() => onResetPartner(partner, displayName)}
                />
              );
            })}
            {unoverriddenPartners.length > 0 ? (
              <div className="mbot-sr-override-footer">
                <span className="mbot-sr-override-footer__hint">{`还有 ${unoverriddenPartners.length} 位伙伴跟随默认模型`}</span>
                <AddPartnerOverridePicker partners={partners} unoverriddenPartners={unoverriddenPartners} onAddOverride={onAddOverride} />
              </div>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

function useDefaultModelMutations(
  passiveModels: PassiveModelsConfig | null,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
) {
  const [savingKey, setSavingKey] = useState<'startup' | 'aux' | 'passive' | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refreshModelsAndRoutes = async (): Promise<void> => {
    setRefreshing(true);
    onError?.(null);
    try {
      await Promise.all([daemonStore.refreshModelsCatalog(true), daemonStore.refreshSmartRoutes()]);
      onFeedback?.('已刷新可用模型与智能路由列表。');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : '刷新模型列表失败。');
    } finally {
      setRefreshing(false);
    }
  };

  const saveDefaultSlot = async (slot: 'startup' | 'aux', patch: UnifiedModelSelectionPatch): Promise<void> => {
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

function usePartnerOverrideMutations(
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

function partitionPartnersForOverrides(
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

function useFocusNavigatedPartner(): void {
  useEffect(() => {
    const focus = (): void => {
      const targetId = consumeSmartRoutesFocusPartnerId();
      if (!targetId || typeof document === 'undefined') return;
      const el = document.querySelector(`[data-partner-override-id="${targetId}"]`) ?? document.querySelector('[aria-label="单独设置的伙伴"]');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    focus();
    return subscribeProviderNavTarget(focus);
  }, []);
}

export function SmartRoutesDefaultsSection({ onFeedback, onError }: SmartRoutesDefaultsSectionProps) {
  const rawPartners = useDaemonStore((s) => s.partners);
  const partners = useMemo(() => filterSelectablePartners(rawPartners), [rawPartners]);
  const partnerDetailsById = useDaemonStore((s) => s.partnerDetailsById);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const catalog = useDaemonStore((s) => s.modelsCatalog.models);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const { defaultHarness, startupModel, auxModel, passiveModels, setFallbackDefaults } = useSettingsModelDefaults();
  const defaultsMut = useDefaultModelMutations(passiveModels, setFallbackDefaults, onFeedback, onError);
  const partnerMut = usePartnerOverrideMutations(partnerDetailsById, onFeedback, onError);
  const { overriddenPartners, unoverriddenPartners } = useMemo(
    () => partitionPartnersForOverrides(partners, partnerDetailsById, partnerMut.addedOverrideIds),
    [partners, partnerDetailsById, partnerMut.addedOverrideIds],
  );
  useFocusNavigatedPartner();

  return (
    <div className="mbot-sr-defaults-stack">
      <div className="mbot-sr-section-head">
        <h4 className="mbot-sr-section-head__title">伙伴的模型</h4>
        <p className="mbot-sr-section-head__desc">
          伙伴都用一个默认模型，个别需要不同的再单独设置。想让伙伴出问题时自动换来源，就选一条智能路由。
        </p>
      </div>
      <DefaultModelsCard
        defaultHarness={defaultHarness} startupModel={startupModel} auxModel={auxModel} passiveModels={passiveModels}
        smartRoutes={smartRoutes} catalog={catalog} claudeAvailable={claudeAvailable} savingKey={defaultsMut.savingKey} refreshing={defaultsMut.refreshing}
        onRefresh={() => void defaultsMut.refreshModelsAndRoutes()}
        onSaveStartup={(patch) => void defaultsMut.saveDefaultSlot('startup', patch)}
        onSaveAux={(patch) => void defaultsMut.saveDefaultSlot('aux', patch)}
        onSavePassive={(patch) => void defaultsMut.saveDefaultPassive(patch)}
      />
      <PartnersOverrideCard
        partners={partners} overriddenPartners={overriddenPartners} unoverriddenPartners={unoverriddenPartners}
        partnerDetailsById={partnerDetailsById} startupModel={startupModel} globalDefaultPassive={passiveModels}
        smartRoutes={smartRoutes} catalog={catalog} claudeAvailable={claudeAvailable} savingPartnerId={partnerMut.savingPartnerId}
        onAddOverride={partnerMut.addOverrideId}
        onSelectPartnerActive={(p, name, patch) => void partnerMut.savePartnerOverride(p, name, patch)}
        onSavePartnerPassive={(p, name, patch) => void partnerMut.savePartnerPassive(p, name, patch)}
        onResetPartner={(p, name) => void partnerMut.resetPartnerOverride(p, name)}
      />
    </div>
  );
}
