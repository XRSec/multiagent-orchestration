/**
 * Purpose: Cindy-aligned UnifiedModelSelector with two-column rail layout, live quota header, Auto/Default row, and quick-config footer.
 * Context: Shared across HeroComposer, ConversationHeaderBar/ComposerBar, and PartnerRuntimeSection for optional/override model selection.
 * Exports/Usage: Export UnifiedModelSelector, UnifiedModelSelectionPatch, and UnifiedModelSelectorProps.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./ModelSelectorFooter.tsx, ./ModelSelectorItems.tsx, ./ModelSelectorRail.tsx.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useAnchoredModelPopover } from './useAnchoredModelPopover.ts';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  pushStoredModelRecent,
  readStoredModelFavorites,
  readStoredModelRecents,
  toggleStoredModelFavorite,
} from '../../store/storage.ts';
import { isSmartRouteModelId, type AgyApiProviderProfile, type CatalogModelEntry, type EffortLevel, type HarnessId, type ModelsCatalogSnapshot } from '../../types/index.ts';
import { ModelSelectorFooter } from './ModelSelectorFooter.tsx';
import {
  DefaultInheritOptionRow,
  ModelOptionRow,
  ModelSearchBar,
  ModelSelectorTriggerBtn,
} from './ModelSelectorItems.tsx';
import { ModelSelectorPartnerPage } from './ModelSelectorPartnerPage.tsx';
import { ModelSelectorRail } from './ModelSelectorRail.tsx';
import {
  resolveActivePartnerName,
  type ModelSelectorPartnerOption,
  type ModelSelectorPartnerPickerProps,
  type PartnerPickerMode,
  type SelectorPaneRail,
} from './modelSelectorPartner.ts';
import {
  buildModelSelectionPatch,
  formatEngineQuotaSummary,
  resolveActiveCustomProviderName,
  resolveEffectiveCatalog,
  resolveEffectiveEffort,
  resolveFastModeControlState,
  resolveRailHeaderTitle,
  resolveRailModelList,
  resolveSelectorTriggerSummary,
  resolveUltracodeControlState,
  sortCatalogModels,
  type ModelRailFilter,
} from './modelSelectorModel.ts';
import { isClaudeHarnessAvailable, resolveDefaultModeAvailability, type ProviderAvailabilityContext } from '../settings/providerAvailability.ts';
import { MOBILE_POPOVER_BREAKPOINT_PX } from './mobilePopoverPosition.ts';
import './modelSelector.css';
import './modelSelectorMobile.css';

export type { ModelSelectorPartnerOption, ModelSelectorPartnerPickerProps, PartnerPickerMode };

export interface UnifiedModelSelectionPatch {
  engine: HarnessId;
  modelId: string | null;
  effortLevel: EffortLevel;
  ultracode: boolean;
  fastMode?: boolean;
}

interface ScopedSelectorOptions {
  portal?: boolean;
  portalAboveTrigger?: boolean;
  onQuickChange?: (patch: { effortLevel?: EffortLevel; ultracode?: boolean; fastMode?: boolean }) => void;
}

export interface UnifiedModelSelectorProps extends ScopedSelectorOptions {
  engine: HarnessId;
  modelId?: string | null;
  effortLevel?: EffortLevel | null;
  ultracode?: boolean;
  fastMode?: boolean;
  engineFilter?: HarnessId | 'all';
  allowNull?: boolean;
  inheritTriggerLabel?: string;
  inheritedModelId?: string | null;
  inheritOptionLabel?: string;
  defaultUnavailable?: boolean;
  placement?: 'top' | 'bottom';
  align?: 'left' | 'right';
  compact?: boolean;
  disabled?: boolean;
  partnerPicker?: ModelSelectorPartnerPickerProps;
  onOpenEngineSettings?: () => void;
  onChange: (next: UnifiedModelSelectionPatch) => void;
}

function emptyMessageForRail(
  rail: ModelRailFilter,
  isSearching: boolean,
  customProviderName?: string | null,
): string {
  if (isSearching) return i18n.t('composer:modelSelector.empty.search');
  if (rail === 'routes') return i18n.t('composer:modelSelector.empty.routes');
  if (rail === 'favorites') return i18n.t('composer:modelSelector.empty.favorites');
  if (rail === 'recent') return i18n.t('composer:modelSelector.empty.recent');
  if (rail === 'claude-code' && customProviderName) {
    return i18n.t('composer:modelSelector.empty.customProvider');
  }
  return i18n.t('composer:modelSelector.empty.default');
}

function useIsMobileSheet(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= MOBILE_POPOVER_BREAKPOINT_PX : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobile(window.innerWidth <= MOBILE_POPOVER_BREAKPOINT_PX);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return isMobile;
}

function useOutsidePopoverClose(
  open: boolean,
  onClose: () => void,
  popoverRef: RefObject<HTMLDivElement | null>,
) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!(e.target instanceof Node)) return;
      const insideWrap = Boolean(wrapRef.current?.contains(e.target));
      const insidePopover = Boolean(popoverRef.current?.contains(e.target));
      if (!insideWrap && !insidePopover) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, popoverRef]);
  return wrapRef;
}

function useSelectorPopoverPane(engineFilter: HarnessId | 'all', hasPartners: boolean) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const defaultModelRail: ModelRailFilter = engineFilter !== 'all' ? engineFilter : 'all';
  const [activeRail, setActiveRail] = useState<SelectorPaneRail>(defaultModelRail);
  const [lastModelRail, setLastModelRail] = useState<ModelRailFilter>(defaultModelRail);

  const closePopover = () => {
    setOpen(false);
    setSearchQuery('');
    setActiveRail((prev) => (prev === 'partners' ? lastModelRail : prev));
  };
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useOutsidePopoverClose(open, closePopover, popoverRef);
  const isPartnersPane = activeRail === 'partners' && hasPartners;
  const modelRailInput: ModelRailFilter = activeRail === 'partners' ? lastModelRail : activeRail;
  const selectRail = (rail: SelectorPaneRail) => {
    setSearchQuery('');
    if (rail !== 'partners') setLastModelRail(rail);
    setActiveRail(rail);
  };
  const togglePartnersPane = () => {
    setSearchQuery('');
    setActiveRail((prev) => (prev === 'partners' ? lastModelRail : 'partners'));
  };

  return {
    open, setOpen, searchQuery, setSearchQuery, closePopover, wrapRef, popoverRef,
    isPartnersPane, lastModelRail, modelRailInput, selectRail, togglePartnersPane,
  };
}

function isCatalogModelSelectable(
  m: CatalogModelEntry,
  engineFilter: HarnessId | 'all',
  claudeAvailable: boolean,
  activeClaudeProviderId: string | null,
  agyApiProviders: readonly AgyApiProviderProfile[],
): boolean {
  if (m.available === false) return false;
  if (m.engine === 'claude-code') {
    if (!claudeAvailable && engineFilter !== 'claude-code') return false;
    return !m.providerId || activeClaudeProviderId === m.providerId;
  }
  if (m.engine === 'agy' && m.providerId) {
    const p = agyApiProviders.find((item) => item.id === m.providerId);
    return Boolean(p && p.enabled && p.hasApiKey);
  }
  return true;
}

function useSelectableCatalog(
  catalog: ModelsCatalogSnapshot,
  engineFilter: HarnessId | 'all',
  claudeAvailable: boolean,
  activeClaudeProviderId: string | null,
  agyApiProviders: readonly AgyApiProviderProfile[],
): CatalogModelEntry[] {
  return useMemo(() => {
    const selectable = resolveEffectiveCatalog(catalog).filter((model) =>
      isCatalogModelSelectable(model, engineFilter, claudeAvailable, activeClaudeProviderId, agyApiProviders),
    );
    return sortCatalogModels(selectable, engineFilter);
  }, [catalog, engineFilter, claudeAvailable, activeClaudeProviderId, agyApiProviders]);
}

function useClaudeProvidersForPicker(open: boolean, catalog: readonly CatalogModelEntry[]) {
  useEffect(() => {
    if (!open) return;
    const { claudeProviders, claudeProvidersLoading } = daemonStore.getState();
    if (claudeProviders.length || claudeProvidersLoading) return;
    if (catalog.some((entry) => entry.engine === 'claude-code' && entry.providerId)) {
      void daemonStore.loadClaudeProviders().catch(() => null);
    }
  }, [open, catalog]);
}

function resolveInheritance(props: UnifiedModelSelectorProps, defaultEngine: HarnessId, defaultModel?: string | null) {
  const useDefault = props.defaultUnavailable === undefined;
  const summaryInputEngine = !props.modelId?.trim() && useDefault ? defaultEngine : props.engine;
  return { summaryInputEngine, inheritedModelId: props.inheritedModelId ?? (useDefault ? defaultModel : null) };
}

function useModelSelectorState(props: UnifiedModelSelectorProps) {
  const { engine, modelId, effortLevel, ultracode = false, fastMode = false, engineFilter = 'all', inheritTriggerLabel } = props;
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog);
  const enginesStatus = useDaemonStore((s) => s.enginesStatus);
  const settings = useDaemonStore((s) => s.settings);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const hasPartners = Boolean(props.partnerPicker && props.partnerPicker.partners.length > 0);
  const pane = useSelectorPopoverPane(engineFilter, hasPartners);
  const [favoriteIds, setFavoriteIds] = useState<string[]>(() => readStoredModelFavorites());
  const [recentIds, setRecentIds] = useState<string[]>(() => readStoredModelRecents());
  useClaudeProvidersForPicker(pane.open && engineFilter !== 'agy', modelsCatalog.models);

  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const availabilityCtx = useMemo<ProviderAvailabilityContext>(
    () => ({ claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus: enginesStatus.agy, agyApiProviders }),
    [claudeProviders, activeClaudeProviderId, agyAccounts, enginesStatus.agy, agyApiProviders],
  );
  const defaultAvailability = useMemo(
    () => resolveDefaultModeAvailability({ defaultStartupModel: settings.defaultStartupModel, defaultHarness: settings.defaultHarness, smartRoutes, catalog: modelsCatalog.models, availabilityCtx }),
    [settings.defaultStartupModel, settings.defaultHarness, smartRoutes, modelsCatalog.models, availabilityCtx],
  );
  const sortedModels = useSelectableCatalog(modelsCatalog, engineFilter, claudeAvailable, activeClaudeProviderId, agyApiProviders);
  const customProviderName = useMemo(() => resolveActiveCustomProviderName(claudeProviders, activeClaudeProviderId, sortedModels), [claudeProviders, activeClaudeProviderId, sortedModels]);
  const railResult = useMemo(() => resolveRailModelList({ models: sortedModels, rail: pane.modelRailInput, query: pane.isPartnersPane ? '' : pane.searchQuery, favoriteIds, recentIds, smartRoutes }), [sortedModels, pane.modelRailInput, pane.isPartnersPane, pane.searchQuery, favoriteIds, recentIds, smartRoutes]);
  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const { summaryInputEngine, inheritedModelId } = resolveInheritance(props, defaultAvailability.engine, settings.defaultStartupModel);
  const summary = useMemo(
    () => resolveSelectorTriggerSummary(summaryInputEngine, modelId, sortedModels, inheritTriggerLabel, smartRoutes, inheritedModelId),
    [summaryInputEngine, modelId, sortedModels, inheritTriggerLabel, smartRoutes, inheritedModelId],
  );
  const effectiveEffort = resolveEffectiveEffort(effortLevel, summary.activeModel);
  const ultra = resolveUltracodeControlState(summary.effectiveEngine, ultracode);
  const fast = resolveFastModeControlState(summary.effectiveEngine, fastMode, summary.activeModel, modelId);
  const quotaSummary = useMemo(() => formatEngineQuotaSummary(enginesStatus, railResult.effectiveRail), [enginesStatus, railResult.effectiveRail]);

  return {
    ...pane, hasPartners, smartRoutes, claudeAvailable, defaultAvailability,
    isDefaultUnavailable: props.defaultUnavailable ?? !defaultAvailability.available,
    effectivePaneRail: (pane.isPartnersPane ? 'partners' : railResult.effectiveRail) as SelectorPaneRail,
    railResult, favoriteSet, summary, effectiveEffort, rawEffortLevel: effortLevel ?? null, ultra, fast, quotaSummary, customProviderName,
    currentSelectedId: summary.isInherit ? null : (modelId?.trim() ?? null),
    toggleFavorite: (entry: CatalogModelEntry) => setFavoriteIds(toggleStoredModelFavorite(entry.id)),
    recordRecent: (entry: CatalogModelEntry) => setRecentIds(pushStoredModelRecent(entry.id)),
  };
}

interface ModelSelectorPopoverProps extends ScopedSelectorOptions {
  engine: HarnessId;
  ultracode: boolean;
  fastMode: boolean;
  engineFilter: HarnessId | 'all';
  allowNull: boolean;
  inheritOptionLabel: string;
  placement: 'top' | 'bottom';
  align: 'left' | 'right';
  partnerPicker?: ModelSelectorPartnerPickerProps;
  onOpenEngineSettings?: () => void;
  onChange: (next: UnifiedModelSelectionPatch) => void;
  s: ReturnType<typeof useModelSelectorState>;
}

function modelListActions(engine: HarnessId, ultracode: boolean, fastMode: boolean, s: ModelSelectorPopoverProps['s'],
  onChange: ModelSelectorPopoverProps['onChange'], t: ReturnType<typeof useTranslation<'composer'>>['t']) {
  const inheritEngineLabel = s.isDefaultUnavailable
    ? t('modelSelector.unavailable')
    : (s.summary.effectiveEngine === 'claude-code' ? (s.customProviderName ?? 'Claude') : 'Antigravity');
  const inheritEngine = s.isDefaultUnavailable ? engine : s.defaultAvailability.engine;
  const selectDefault = () => onChange({
    engine: inheritEngine,
    modelId: null,
    effortLevel: s.effectiveEffort,
    ultracode: inheritEngine === 'claude-code' ? ultracode : false,
    ...(inheritEngine !== 'claude-code' && fastMode ? { fastMode: false } : {}),
  });
  const selectEntry = (picked: CatalogModelEntry) => {
    s.recordRecent(picked);
    const routeEffort = isSmartRouteModelId(picked.id) ? picked.defaultEffort : undefined;
    onChange(buildModelSelectionPatch(picked, routeEffort ?? s.rawEffortLevel, ultracode, fastMode ? true : undefined));
  };
  return { inheritEngineLabel, selectDefault, selectEntry };
}

function ModelSelectorListSection({
  engine, ultracode, fastMode, allowNull, inheritOptionLabel, onChange, s,
}: Pick<ModelSelectorPopoverProps, 'engine' | 'ultracode' | 'fastMode' | 'allowNull' | 'inheritOptionLabel' | 'onChange' | 's'>) {
  const { t } = useTranslation('composer');
  const headerTitle = resolveRailHeaderTitle(s.railResult.effectiveRail, s.railResult.isSearching, s.customProviderName);
  const { inheritEngineLabel, selectDefault, selectEntry } = modelListActions(engine, ultracode, fastMode, s, onChange, t);
  return (
    <div className="mbot-msel-main">
      <div className="mbot-msel-rail-header">
        <span className="mbot-msel-rail-header__title">{headerTitle}</span>
        {s.quotaSummary ? <span className="mbot-msel-rail-header__quota" title={s.quotaSummary}>{s.quotaSummary}</span> : null}
      </div>
      <div className="mbot-msel-list" role="listbox" aria-label={t('modelSelector.catalogAria')}>
        {allowNull && !s.railResult.isSearching ? (
          <DefaultInheritOptionRow selected={s.summary.isInherit} label={inheritOptionLabel} engineLabel={inheritEngineLabel} onSelect={selectDefault} />
        ) : null}
        {s.railResult.items.map((entry) => (
          <ModelOptionRow
            key={isSmartRouteModelId(entry.id) ? entry.id : `${entry.engine}:${entry.id}`}
            entry={entry}
            selected={!s.summary.isInherit && entry.id === s.currentSelectedId && (isSmartRouteModelId(entry.id) || entry.engine === s.summary.effectiveEngine)}
            isFavorite={s.favoriteSet.has(entry.id)} activeEffort={s.effectiveEffort} customProviderName={s.customProviderName}
            onSelect={selectEntry} onToggleFavorite={s.toggleFavorite}
          />
        ))}
        {s.railResult.items.length === 0 ? <div className="mbot-msel-empty">{emptyMessageForRail(s.railResult.effectiveRail, s.railResult.isSearching, s.customProviderName)}</div> : null}
      </div>
    </div>
  );
}

function PopoverSheetHeader({ isPartnersPane, onClose }: { isPartnersPane: boolean; onClose: () => void }) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-msel-sheet-head">
      <span className="mbot-msel-sheet-handle" aria-hidden="true" />
      <div className="mbot-msel-sheet-bar">
        <span className="mbot-msel-sheet-title">{isPartnersPane ? t('modelSelector.sheetTitlePartners') : t('modelSelector.sheetTitleModels')}</span>
        <button type="button" className="mbot-msel-sheet-close" aria-label={t('modelSelector.closeSheetAria')} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function quickControlHandler({ onQuickChange, onChange, s }: ModelSelectorPopoverProps) {
  if (!onQuickChange) return onChange;
  return (next: UnifiedModelSelectionPatch) => {
    if (next.effortLevel !== s.effectiveEffort) onQuickChange({ effortLevel: next.effortLevel });
    else if (next.fastMode !== undefined && next.fastMode !== s.fast.activeBadge) onQuickChange({ fastMode: next.fastMode });
    else if (next.ultracode !== s.ultra.activeBadge) onQuickChange({ ultracode: next.ultracode });
  };
}

function ModelSelectorPopover(props: ModelSelectorPopoverProps) {
  const { t } = useTranslation('composer');
  const { s, ultracode, fastMode, engineFilter, placement, align, onOpenEngineSettings } = props;
  const onChange = quickControlHandler(props);
  const isMobileSheet = useIsMobileSheet();
  const portalEnabled = props.portal ?? props.portalAboveTrigger ?? true;
  const anchored = Boolean(portalEnabled && !isMobileSheet);
  useAnchoredModelPopover(anchored, s.wrapRef, s.popoverRef, placement, align);
  const popoverClass = `mbot-msel-popover mbot-msel-popover--${placement}${align === 'right' ? ' mbot-msel-popover--right' : ''}`;
  const openSettings = () => { s.closePopover(); if (onOpenEngineSettings) onOpenEngineSettings(); else daemonStore.openSettings('engines'); };
  const content = (
    <>
      <div className="mbot-msel-mobile-backdrop" aria-hidden="true" onClick={s.closePopover} />
      <div ref={s.popoverRef} className={popoverClass} role="dialog" aria-label={t('modelSelector.dialogAria')}>
        <PopoverSheetHeader isPartnersPane={s.isPartnersPane} onClose={s.closePopover} />
        <ModelSearchBar query={s.searchQuery} placeholder={s.isPartnersPane ? t('modelSelector.searchPartnersPlaceholder') : t('modelSelector.searchModelsPlaceholder')} onChange={s.setSearchQuery} />
        <div className="mbot-msel-body">
          <ModelSelectorRail activeRail={s.effectivePaneRail} engineFilter={engineFilter} claudeLabel={s.customProviderName} routeCount={s.smartRoutes.length} showPartnersRail={s.hasPartners} onSelectRail={s.selectRail} />
          {s.isPartnersPane && props.partnerPicker ? (
            <ModelSelectorPartnerPage partnerPicker={props.partnerPicker} searchQuery={s.searchQuery} onBackToModels={() => s.selectRail(s.lastModelRail)} />
          ) : (
            <ModelSelectorListSection engine={props.engine} ultracode={ultracode} fastMode={fastMode} allowNull={props.allowNull} inheritOptionLabel={props.inheritOptionLabel} onChange={props.onChange} s={s} />
          )}
        </div>
        <ModelSelectorFooter
          activeModel={s.summary.activeModel} activeEngine={s.summary.effectiveEngine} activeEffort={s.effectiveEffort}
          ultracode={ultracode} fastMode={s.fast.activeBadge} partnerPicker={props.partnerPicker} isPartnersPaneActive={s.isPartnersPane}
          onTogglePartnersPane={s.togglePartnersPane} onOpenSettings={openSettings}
          onEffortChange={(lvl) => onChange({ engine: s.summary.effectiveEngine, modelId: s.currentSelectedId, effortLevel: lvl, ultracode: s.ultra.activeBadge })}
          onToggleUltracode={(next) => onChange({ engine: s.summary.effectiveEngine, modelId: s.currentSelectedId, effortLevel: s.effectiveEffort, ultracode: next })}
          onToggleFastMode={(next) => onChange({ engine: s.summary.effectiveEngine, modelId: s.currentSelectedId, effortLevel: s.effectiveEffort, ultracode: s.ultra.activeBadge, fastMode: next })}
        />
      </div>
    </>
  );
  return (isMobileSheet || anchored) && typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}

export function UnifiedModelSelector(props: UnifiedModelSelectorProps) {
  const { t } = useTranslation('composer');
  const {
    engine, ultracode = false, fastMode = false, engineFilter = 'all', allowNull = true,
    inheritOptionLabel, placement = 'top', align = 'left',
    compact = false, disabled = false, partnerPicker, onOpenEngineSettings, onChange,
  } = props;
  const resolvedInheritOptionLabel = inheritOptionLabel ?? t('modelSelector.inheritOptionDefault');
  const s = useModelSelectorState(props);
  const triggerEngineLabel =
    s.summary.isInherit && s.isDefaultUnavailable
      ? t('modelSelector.unavailable')
      : s.summary.activeModel?.providerName ||
        (s.summary.effectiveEngine === 'claude-code' ? (s.customProviderName ?? 'Claude') : 'Antigravity');
  const partnerLabel = partnerPicker ? resolveActivePartnerName(partnerPicker) : null;

  return (
    <div ref={s.wrapRef} className="mbot-msel-wrap" data-testid="unified-model-selector">
      <ModelSelectorTriggerBtn
        disabled={disabled}
        open={s.open}
        compact={compact}
        partnerLabel={partnerLabel}
        engineLabel={triggerEngineLabel}
        displayName={s.summary.displayName}
        effectiveEffort={s.effectiveEffort}
        activeUltraBadge={s.ultra.activeBadge}
        ultraTooltip={s.ultra.tooltip}
        activeFastModeBadge={s.fast.activeBadge}
        fastModeTooltip={s.fast.tooltip}
        onToggle={() => (s.open ? s.closePopover() : s.setOpen(true))}
      />
      {s.open ? (
        <ModelSelectorPopover
          engine={engine}
          ultracode={ultracode}
          fastMode={fastMode}
          engineFilter={engineFilter}
          allowNull={allowNull}
          inheritOptionLabel={resolvedInheritOptionLabel}
          onQuickChange={props.onQuickChange}
          portal={props.portal}
          portalAboveTrigger={props.portalAboveTrigger}
          placement={placement}
          align={align}
          partnerPicker={partnerPicker}
          onOpenEngineSettings={onOpenEngineSettings}
          onChange={onChange}
          s={s}
        />
      ) : null}
    </div>
  );
}
