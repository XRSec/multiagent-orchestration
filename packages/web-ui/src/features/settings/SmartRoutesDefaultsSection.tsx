/**
 * Purpose: Cindy-style Partner Models section with Default Model (plus collapsible aux/passive defaults) and Partner Overrides picker.
 * Context: Rendered directly beneath the routes list in SmartRoutesDetailPane; persists via daemonStore.saveSettings and fetchPartnerDetail+savePartner.
 * Exports/Usage: Export SmartRoutesDefaultsSection and SmartRoutesDefaultsSectionProps from './SmartRoutesDefaultsSection.tsx'.
 * Prerequisites: React 19, lucide-react, react-i18next, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../model-selector/UnifiedModelSelector.tsx, ./SmartRoutesPassiveControls.tsx.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type {
  CatalogModelEntry,
  HarnessId,
  ModelTier,
  PartnerDetailRecord,
  PassiveModelsConfig,
  RegisteredPartnerRecord,
  SmartRouteRecord,
} from '../../types/index.ts';
import { UnifiedModelSelector, type UnifiedModelSelectionPatch } from '../model-selector/UnifiedModelSelector.tsx';
import { isDefaultPartnerId } from '../partners/partnerEditorModel.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { getPartnerDisplayName, getPartnerInitial } from '../sidebar/sidebarSelectors.ts';
import { formatPassiveSummary, isClaudeHarnessAvailable } from './providerAvailability.ts';
import { resolveEffectivePartnerModelDisplay } from './smartRoutesModel.ts';
import {
  DefaultModelAssignmentRow,
  PartnersOverrideEmptyRow,
  partitionPartnersForOverrides,
  resolveAuxSummaryLabel,
  resolveModelSlotSummaryLabel,
  useDefaultModelMutations,
  useFocusNavigatedPartner,
  usePartnerOverrideMutations,
  useSettingsModelDefaults,
} from './SmartRoutesDefaultsHelpers.tsx';
import {
  AddPartnerOverridePicker,
  DefaultPassiveModelsRow,
  PartnerPassiveModelsBar,
  type DefaultModelSlot,
} from './SmartRoutesPassiveControls.tsx';

export interface SmartRoutesDefaultsSectionProps {
  readonly onFeedback?: (message: string) => void;
  readonly onError?: (message: string | null) => void;
}

interface DefaultModelsCardProps {
  readonly defaultHarness: HarnessId;
  readonly startupModel: string | null;
  readonly auxModel: string | null;
  readonly companionModel: string | null;
  readonly memoryCurationModel: string | null;
  readonly passiveModels: PassiveModelsConfig | null;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly savingKey: DefaultModelSlot | 'passive' | null;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly onSaveStartup: (patch: UnifiedModelSelectionPatch) => void;
  readonly onSaveAux: (patch: UnifiedModelSelectionPatch) => void;
  readonly onSaveCompanion: (patch: UnifiedModelSelectionPatch) => void;
  readonly onSaveMemoryCuration: (patch: UnifiedModelSelectionPatch) => void;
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

function AdvancedDefaultsCollapse({
  defaultHarness, auxModel, companionModel, memoryCurationModel, passiveModels, smartRoutes, catalog, claudeAvailable, savingKey, onSaveAux, onSaveCompanion, onSaveMemoryCuration, onSavePassive,
}: Pick<DefaultModelsCardProps, 'defaultHarness' | 'auxModel' | 'companionModel' | 'memoryCurationModel' | 'passiveModels' | 'smartRoutes' | 'catalog' | 'claudeAvailable' | 'savingKey' | 'onSaveAux' | 'onSaveCompanion' | 'onSaveMemoryCuration' | 'onSavePassive'>) {
  const { t } = useTranslation('providers');
  const [expanded, setExpanded] = useState(false);
  const auxSummary = resolveAuxSummaryLabel(auxModel, smartRoutes, catalog);
  const followAuxShort = t('routes.defaults.followAux');
  const companionSummary = resolveModelSlotSummaryLabel(companionModel, followAuxShort, smartRoutes, catalog);
  const memorySummary = resolveModelSlotSummaryLabel(memoryCurationModel, followAuxShort, smartRoutes, catalog);
  const passiveSummary = formatPassiveSummary(passiveModels, claudeAvailable);

  return (
    <div className="mbot-sr-sub-section">
      <button type="button" className="mbot-sr-sub-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <span className="mbot-sr-sub-toggle__label">{t('routes.defaults.auxAndPassiveToggle')}</span>
        <span className="mbot-sr-sub-toggle__right">
          <span className="mbot-sr-sub-toggle__summary">
            {t('routes.defaults.auxAndPassiveSummary', { aux: auxSummary, companion: companionSummary, memory: memorySummary, passive: passiveSummary })}
          </span>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>
      {expanded ? (
        <div className="mbot-sr-sub-body">
          <DefaultModelAssignmentRow
            title={t('routes.defaults.auxTitle')} description={t('routes.defaults.auxDesc')} engine={defaultHarness}
            modelId={auxModel} inheritLabel={t('routes.defaults.followDefaultModel')} saving={savingKey === 'aux'} onSelect={onSaveAux}
          />
          <DefaultModelAssignmentRow
            title={t('routes.defaults.companionTitle')} description={t('routes.defaults.companionDesc')} engine={defaultHarness}
            modelId={companionModel} inheritLabel={t('routes.defaults.followAuxModel')} saving={savingKey === 'companion'} onSelect={onSaveCompanion}
          />
          <DefaultModelAssignmentRow
            title={t('routes.defaults.memoryCurationTitle')} description={t('routes.defaults.memoryCurationDesc')} engine={defaultHarness}
            modelId={memoryCurationModel} inheritLabel={t('routes.defaults.followAuxModel')} saving={savingKey === 'memoryCuration'} onSelect={onSaveMemoryCuration}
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
  const { t } = useTranslation('providers');
  const { defaultHarness, startupModel, savingKey, refreshing, onRefresh, onSaveStartup } = props;
  return (
    <section className="mbot-sr-card mbot-sr-card--flush" aria-label={t('routes.defaults.defaultModelAria')}>
      <div className="mbot-sr-default-row mbot-sr-default-row--primary">
        <div className="mbot-sr-default-row__left">
          <div className="mbot-sr-default-row__info">
            <span className="mbot-sr-default-row__title">{t('routes.defaults.defaultModelTitle')}</span>
            <span className="mbot-sr-default-row__desc">{t('routes.defaults.defaultModelDesc')}</span>
          </div>
        </div>
        <div className="mbot-sr-default-row__control">
          <button
            type="button" className="mbot-sr-refresh-btn" aria-label={t('routes.defaults.refreshBtnAria')}
            title={t('routes.defaults.refreshBtnAria')} disabled={refreshing} onClick={onRefresh}
          >
            <RefreshCw size={13} className={refreshing ? 'mbot-sr-spin' : undefined} />
          </button>
          <UnifiedModelSelector
            engine={defaultHarness} engineFilter="all" modelId={startupModel} allowNull compact align="right"
            placement="bottom" disabled={savingKey === 'startup'} inheritTriggerLabel={t('routes.defaults.followSystemDefault')}
            inheritOptionLabel={t('routes.defaults.followSystemDefault')} onChange={onSaveStartup}
          />
        </div>
      </div>
      <AdvancedDefaultsCollapse {...props} />
    </section>
  );
}

function PartnerOverrideRow(props: PartnerOverrideRowProps) {
  const { t } = useTranslation('providers');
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
              {isDefault ? <Badge tone="accent" size="xs">{t('routes.defaults.defaultBadge')}</Badge> : null}
              {partner.readOnly ? <Badge tone="outline" size="xs">{t('routes.defaults.readOnlyBadge')}</Badge> : null}
            </div>
            <span className="mbot-sr-default-row__desc" title={effective.hint}>{effective.hint}</span>
          </div>
        </div>
        <div className="mbot-sr-default-row__control">
          <UnifiedModelSelector
            engine={partner.defaultHarness} engineFilter="all" modelId={effective.modelId}
            effortLevel={partner.defaultEffort ?? null} ultracode={Boolean(partner.ultracode)} fastMode={Boolean(partner.fastMode)}
            allowNull compact align="right" placement="top" disabled={isDisabled}
            inheritTriggerLabel={t('routes.defaults.followDefaultModel')} inheritOptionLabel={t('routes.defaults.followDefaultModel')} onChange={onSelectActive}
          />
          {!partner.readOnly ? (
            <button type="button" className="mbot-sr-reset-btn" title={t('routes.defaults.resetPartnerTitle', { name: displayName })} disabled={saving} onClick={onReset}>
              <RotateCcw size={12} /><span>{t('common.actions.resetDefault')}</span>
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

function PartnersOverrideCard(props: PartnersOverrideCardProps) {
  const { t } = useTranslation('providers');
  const {
    partners, overriddenPartners, unoverriddenPartners, partnerDetailsById, startupModel, globalDefaultPassive,
    smartRoutes, catalog, claudeAvailable, savingPartnerId, onAddOverride, onSelectPartnerActive, onSavePartnerPassive, onResetPartner,
  } = props;

  return (
    <div className="mbot-sr-overrides-block">
      <h5 className="mbot-sr-subhead">{t('routes.defaults.overriddenPartnersTitle')}</h5>
      <section className="mbot-sr-card mbot-sr-card--flush" data-partner-overrides-card="true" aria-label={t('routes.defaults.overriddenPartnersTitle')}>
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
                <span className="mbot-sr-override-footer__hint">{t('routes.defaults.remainingPartnersHint', { count: unoverriddenPartners.length })}</span>
                <AddPartnerOverridePicker partners={partners} unoverriddenPartners={unoverriddenPartners} onAddOverride={onAddOverride} />
              </div>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

export function SmartRoutesDefaultsSection({ onFeedback, onError }: SmartRoutesDefaultsSectionProps) {
  const { t } = useTranslation('providers');
  const rawPartners = useDaemonStore((s) => s.partners);
  const partners = useMemo(() => filterSelectablePartners(rawPartners), [rawPartners]);
  const partnerDetailsById = useDaemonStore((s) => s.partnerDetailsById);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const catalog = useDaemonStore((s) => s.modelsCatalog.models);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const { defaultHarness, startupModel, auxModel, companionModel, memoryCurationModel, passiveModels, setFallbackDefaults } = useSettingsModelDefaults();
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
        <h4 className="mbot-sr-section-head__title">{t('routes.defaults.sectionTitle')}</h4>
        <p className="mbot-sr-section-head__desc">{t('routes.defaults.sectionDesc')}</p>
      </div>
      <DefaultModelsCard
        defaultHarness={defaultHarness} startupModel={startupModel} auxModel={auxModel}
        companionModel={companionModel} memoryCurationModel={memoryCurationModel} passiveModels={passiveModels}
        smartRoutes={smartRoutes} catalog={catalog} claudeAvailable={claudeAvailable} savingKey={defaultsMut.savingKey} refreshing={defaultsMut.refreshing}
        onRefresh={() => void defaultsMut.refreshModelsAndRoutes()}
        onSaveStartup={(patch) => void defaultsMut.saveDefaultSlot('startup', patch)}
        onSaveAux={(patch) => void defaultsMut.saveDefaultSlot('aux', patch)}
        onSaveCompanion={(patch) => void defaultsMut.saveDefaultSlot('companion', patch)}
        onSaveMemoryCuration={(patch) => void defaultsMut.saveDefaultSlot('memoryCuration', patch)}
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
