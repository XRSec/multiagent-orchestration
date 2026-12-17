/**
 * Purpose: Cindy-style Smart Routes detail pane with 3-column SmartRouteTopologyGraph, inline dry-run preview, and SmartRouteEditor modal.
 * Context: Rendered inside EnginesSettingsSection's right detail pane when `{ kind: 'smart-routes' }` is selected on the left rail.
 * Exports/Usage: Export SmartRoutesDetailPane from './SmartRoutesDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SmartRouteTopologyGraph.tsx, ./SmartRouteDryRunPanel.tsx, ./SmartRouteEditor.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Play, Plus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  SmartRoutePriorityPreset,
  SmartRouteRecord,
  SmartRouteSource,
} from '../../types/index.ts';
import { SmartRouteDryRunCard, useSmartRouteDryRun } from './SmartRouteDryRunPanel.tsx';
import { SmartRouteEditor } from './SmartRouteEditor.tsx';
import {
  SmartRoutePriorityPresetSelector,
  SmartRouteWeightInput,
} from './SmartRouteStrategyControls.tsx';
import { SmartRoutesDefaultsSection } from './SmartRoutesDefaultsSection.tsx';
import { SmartRouteTopologyGraph } from './SmartRouteTopologyGraph.tsx';
import {
  buildSmartRoutePriorityUpsertPayload,
  clampSmartRouteWeight,
  formatSmartRoutePriorityLabel,
  formatSmartRouteWeightBadge,
  normalizeSmartRoutePriorityPreset,
  updateRouteSourceWeight,
} from './smartRoutePriorityModel.ts';
import {
  SMART_ROUTE_PRESETS,
  buildSourceKey,
  formatRouteEffortLabel,
  type SmartRoutePreset,
} from './smartRoutesModel.ts';
import {
  getSmartRouteSourceAvailability,
  inferDefaultSmartRouteSourceTier,
  isSourceDeleted,
  summarizeRouteAvailability,
  type ProviderAvailabilityContext,
} from './providerAvailability.ts';
import {
  buildSmartRouteTopologyLayout,
  formatSmartRouteStrategyLabel,
  formatSmartRouteTierLabel,
  formatSourceOfflineLabel,
  resolveTopologySourceProviderLabel,
} from './smartRouteTopologyModel.ts';

export interface SmartRoutesDetailPaneProps {
  readonly agyAccounts?: readonly AntigravityAccountSummary[];
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
}

function SmartRoutesHeader() {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-head">
      <div className="mbot-sr-head__title-row">
        <span className="mbot-sr-head__icon" aria-hidden="true"><Sparkles size={15} /></span>
        <h3 className="mbot-pd-head__title">{t('routes.detailPane.title')}</h3>
      </div>
      <p className="mbot-sr-head__desc">{t('routes.detailPane.desc')}</p>
    </div>
  );
}

function FlowGraphHeader({ hasAccountsColumn }: { readonly hasAccountsColumn: boolean }) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-card__head">
      <div>
        <h4 className="mbot-sr-card__title">{t('routes.detailPane.flowTitle')}</h4>
        <p className="mbot-sr-card__desc">
          {hasAccountsColumn ? t('routes.detailPane.flowDesc3Col') : t('routes.detailPane.flowDesc2Col')}
        </p>
      </div>
      <div className="mbot-sr-legend" aria-hidden="true">
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--solid" /><span>{t('routes.detailPane.legendPrimary')}</span></span>
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--dashed" /><span>{t('routes.detailPane.legendFallback')}</span></span>
      </div>
    </div>
  );
}

function RouteTierPills({ route }: { readonly route: SmartRouteRecord }) {
  const { t } = useTranslation('providers');
  if (route.strategy !== 'auto' || route.sources.length === 0) return null;
  return (
    <span className="mbot-sr-route-row__tiers" aria-label={t('routes.detailPane.tiersAria')}>
      {route.sources.map((src) => {
        const tier = inferDefaultSmartRouteSourceTier(src);
        return (
          <span
            key={buildSourceKey(src)}
            className={`mbot-srt-tag mbot-srt-tag--tier-${tier}`}
            title={`${src.modelId} · ${formatSmartRouteTierLabel(tier)}`}
          >
            {formatSmartRouteTierLabel(tier)}
          </span>
        );
      })}
    </span>
  );
}

interface UnavailableRouteSourceItem {
  readonly source: SmartRouteSource;
  readonly index: number;
  readonly providerLabel: string;
  readonly statusLabel: string;
  readonly deleted: boolean;
}

function collectUnavailableRouteSources(
  route: SmartRouteRecord,
  availabilityCtx: ProviderAvailabilityContext,
  catalog: readonly CatalogModelEntry[],
  claudeProviders: readonly ClaudeProviderProfile[],
  agyApiProviders: readonly AgyApiProviderProfile[],
): UnavailableRouteSourceItem[] {
  const items: UnavailableRouteSourceItem[] = [];
  route.sources.forEach((source, index) => {
    const availability = getSmartRouteSourceAvailability(source, availabilityCtx);
    if (availability.available) return;
    const deleted = isSourceDeleted(availability);
    items.push({
      source,
      index,
      providerLabel: resolveTopologySourceProviderLabel(source, catalog, claudeProviders, agyApiProviders),
      statusLabel: deleted ? i18n.t('providers:routes.offline.providerDeleted') : formatSourceOfflineLabel(availability),
      deleted,
    });
  });
  return items;
}

function RouteOfflineSourcesStrip({
  route,
  items,
  removingSourceKey,
  onRemoveSource,
}: {
  readonly route: SmartRouteRecord;
  readonly items: readonly UnavailableRouteSourceItem[];
  readonly removingSourceKey: string | null;
  readonly onRemoveSource: (sourceIndex: number) => void;
}) {
  const { t } = useTranslation('providers');
  if (items.length === 0) return null;
  return (
    <div className="mbot-sr-route-offline-strip" data-testid="route-offline-sources">
      {items.map((item) => {
        const busyThis = removingSourceKey === `${route.id}::${item.index}`;
        return (
          <div key={`${buildSourceKey(item.source)}::${item.index}`} className={`mbot-sr-route-offline-chip${item.deleted ? ' mbot-sr-route-offline-chip--deleted' : ''}`}>
            <span className="mbot-sr-route-offline-chip__provider">{item.providerLabel}</span>
            <code className="mbot-sr-route-offline-chip__model">{item.source.modelId}</code>
            <Badge tone={item.deleted ? 'danger' : 'warn'} size="xs">{item.statusLabel}</Badge>
            <button
              type="button"
              className="mbot-sr-route-offline-chip__remove"
              data-testid="route-remove-offline-source-btn"
              aria-label={t('routes.detailPane.removeOfflineAria', { routeName: route.name, modelId: item.source.modelId })}
              disabled={removingSourceKey !== null}
              onClick={() => onRemoveSource(item.index)}
            >
              {busyThis ? t('common.actions.removing') : t('common.actions.remove')}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function SourceWeightChip({
  source,
  provider,
  weight,
  disabled,
  onChange,
}: {
  readonly source: SmartRouteSource;
  readonly provider: string;
  readonly weight: number;
  readonly disabled: boolean;
  readonly onChange: (nextW: number) => void;
}) {
  return (
    <div className="mbot-sr-route-offline-chip">
      <span className="mbot-sr-route-offline-chip__provider">{provider}</span>
      <code className="mbot-sr-route-offline-chip__model">{source.modelId}</code>
      <SmartRouteWeightInput weight={weight} modelLabel={`${provider} ${source.modelId}`} disabled={disabled} onChange={onChange} />
    </div>
  );
}

function RouteSourceWeightsBar(props: {
  readonly route: SmartRouteRecord;
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeProviders: readonly ClaudeProviderProfile[];
  readonly agyApiProviders: readonly AgyApiProviderProfile[];
  readonly saving: boolean;
  readonly onSaveSources: (nextSources: SmartRouteSource[]) => void;
}) {
  const { t } = useTranslation('providers');
  const { route, catalog, claudeProviders, agyApiProviders, saving, onSaveSources } = props;
  const [draftWeights, setDraftWeights] = useState<number[]>(() => route.sources.map((s) => clampSmartRouteWeight(s.weight)));
  const sourceSig = route.sources.map((s) => `${buildSourceKey(s)}:${clampSmartRouteWeight(s.weight)}`).join(',');
  useEffect(() => { setDraftWeights(route.sources.map((s) => clampSmartRouteWeight(s.weight))); }, [sourceSig, route.sources]);
  if (route.sources.length === 0) return null;
  const dirty = route.sources.some((s, idx) => clampSmartRouteWeight(s.weight) !== (draftWeights[idx] ?? 50));
  const handleSave = () => {
    let next = [...route.sources];
    draftWeights.forEach((w, idx) => { next = updateRouteSourceWeight(next, idx, w); });
    onSaveSources(next);
  };
  return (
    <div className="mbot-sr-route-offline-strip" style={{ gap: 8, paddingTop: 7, paddingBottom: 7 }} data-testid={`route-weights-bar-${route.id}`}>
      {route.sources.map((src, idx) => (
        <SourceWeightChip
          key={`${buildSourceKey(src)}::w::${idx}`}
          source={src}
          provider={resolveTopologySourceProviderLabel(src, catalog, claudeProviders, agyApiProviders)}
          weight={draftWeights[idx] ?? clampSmartRouteWeight(src.weight)}
          disabled={saving}
          onChange={(nextW) => setDraftWeights((prev) => prev.map((v, i) => (i === idx ? nextW : v)))}
        />
      ))}
      {dirty ? <Button type="button" variant="secondary" size="xs" disabled={saving} onClick={handleSave}>{saving ? t('routes.detailPane.saving') : t('routes.detailPane.saveWeights')}</Button> : null}
    </div>
  );
}

function RouteAutoPriorityStrip({ route, saving, onChangePreset }: {
  readonly route: SmartRouteRecord;
  readonly saving: boolean;
  readonly onChangePreset: (next: SmartRoutePriorityPreset) => void;
}) {
  const { t } = useTranslation('providers');
  if (route.strategy !== 'auto') return null;
  return (
    <div className="mbot-sr-route-offline-strip" style={{ gap: 8, paddingTop: 7, paddingBottom: 7 }} data-testid={`route-priority-strip-${route.id}`}>
      <span className="mbot-sr-dryrun-card__label">{t('routes.detailPane.priorityStripLabel')}</span>
      <SmartRoutePriorityPresetSelector value={normalizeSmartRoutePriorityPreset(route.priorityPreset)} disabled={saving} showHint={false} onChange={onChangePreset} />
    </div>
  );
}

function RouteRowTriggerButton(props: {
  readonly route: SmartRouteRecord;
  readonly strategy: 'auto' | 'ordered';
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly onEdit: () => void;
}) {
  const { t } = useTranslation('providers');
  const { route, strategy, availabilityCtx, onEdit } = props;
  const primaryEffort = route.sources[0]?.effortLevel;
  const customEffortCount = route.sources.filter((s) => Boolean(s.effortLevel)).length;
  const customWeightCount = route.sources.filter((s) => typeof s.weight === 'number' && s.weight !== 50).length;
  const availSummary = summarizeRouteAvailability(route.sources, availabilityCtx);
  return (
    <button type="button" className="mbot-sr-route-row-trigger" onClick={onEdit}>
      <span className="mbot-sr-route-row__left">
        <span className="mbot-sr-route-row__icon" aria-hidden="true"><Sparkles size={13} /></span>
        <span className="mbot-sr-route-row__name">{route.name}</span>
        <span className={`mbot-srt-tag mbot-srt-tag--${strategy}`}>{formatSmartRouteStrategyLabel(strategy)}</span>
        {strategy === 'auto' ? <Badge tone="neutral" size="xs">{formatSmartRoutePriorityLabel(route.priorityPreset)}</Badge> : null}
        {route.description ? <span className="mbot-sr-route-row__desc">{route.description}</span> : null}
      </span>
      <span className="mbot-sr-route-row__right">
        <RouteTierPills route={route} />
        {customWeightCount > 0 ? <Badge tone="neutral" size="xs">{formatSmartRouteWeightBadge(route.sources[0]?.weight)}</Badge> : null}
        {availSummary.summaryLabel ? <span className="mbot-sr-route-offline-meta">{availSummary.summaryLabel}</span> : null}
        {primaryEffort ? <Badge tone="info" size="xs">{t('routes.detailPane.effortBadge', { effort: formatRouteEffortLabel(primaryEffort) })}</Badge>
          : customEffortCount > 0 ? <Badge tone="neutral" size="xs">{t('routes.detailPane.customEffortSources', { count: customEffortCount })}</Badge> : null}
        <span className="mbot-sr-route-row__count">{t('routes.topology.sourceCount', { count: route.sources.length })}</span>
        <ChevronRight size={14} className="mbot-sr-route-row__chevron" />
      </span>
    </button>
  );
}

export function RouteRowItem(props: {
  readonly route: SmartRouteRecord;
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly catalog?: readonly CatalogModelEntry[];
  readonly claudeProviders?: readonly ClaudeProviderProfile[];
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
  readonly removingSourceKey?: string | null;
  readonly onEdit: () => void;
  readonly onRemoveSource?: (sourceIndex: number) => void;
  readonly onSaveRoute?: (route: SmartRouteRecord, patch: { readonly priorityPreset?: SmartRoutePriorityPreset; readonly sources?: readonly SmartRouteSource[] }) => void;
}) {
  const { t } = useTranslation('providers');
  const { route, availabilityCtx, catalog = [], claudeProviders = [], agyApiProviders = [], removingSourceKey = null, onEdit, onRemoveSource, onSaveRoute } = props;
  const [savingInline, setSavingInline] = useState(false);
  const strategy = route.strategy === 'auto' ? 'auto' : 'ordered';
  const unavailableItems = collectUnavailableRouteSources(route, availabilityCtx, catalog, claudeProviders, agyApiProviders);
  const dryRunKey = `${route.updatedAt}::${strategy}::${route.priorityPreset ?? ''}::${route.sources.map((s) => `${buildSourceKey(s)}:${s.tier ?? ''}:${s.weight ?? ''}`).join(',')}`;
  const dryRun = useSmartRouteDryRun(route.id, dryRunKey);
  const commitPatch = async (patch: { readonly priorityPreset?: SmartRoutePriorityPreset; readonly sources?: readonly SmartRouteSource[] }) => {
    if (onSaveRoute) { onSaveRoute(route, patch); return; }
    setSavingInline(true);
    try { await daemonStore.upsertSmartRoute(buildSmartRoutePriorityUpsertPayload(route, patch)); }
    finally { setSavingInline(false); }
  };
  const handleRemove = (idx: number) => {
    if (onRemoveSource) { onRemoveSource(idx); return; }
    void commitPatch({ sources: route.sources.filter((_, i) => i !== idx) });
  };
  return (
    <div className="mbot-sr-route-item" role="listitem">
      <div className="mbot-sr-route-row-shell">
        <RouteRowTriggerButton route={route} strategy={strategy} availabilityCtx={availabilityCtx} onEdit={onEdit} />
        <button type="button" className="mbot-sr-try-btn" disabled={dryRun.loading} aria-label={t('routes.detailPane.tryAria', { name: route.name })} onClick={() => void dryRun.run()}>
          <Play size={11} /><span>{dryRun.loading ? t('routes.dryRun.running') : t('routes.dryRun.tryBtn')}</span>
        </button>
      </div>
      <RouteAutoPriorityStrip route={route} saving={savingInline} onChangePreset={(next) => void commitPatch({ priorityPreset: next })} />
      <RouteSourceWeightsBar route={route} catalog={catalog} claudeProviders={claudeProviders} agyApiProviders={agyApiProviders} saving={savingInline} onSaveSources={(nextSources) => void commitPatch({ sources: nextSources })} />
      <RouteOfflineSourcesStrip route={route} items={unavailableItems} removingSourceKey={removingSourceKey} onRemoveSource={handleRemove} />
      <SmartRouteDryRunCard result={dryRun.result} error={dryRun.error} inline onClear={dryRun.clear} />
    </div>
  );
}

function RoutesListCard(props: {
  readonly routes: readonly SmartRouteRecord[];
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeProviders: readonly ClaudeProviderProfile[];
  readonly agyApiProviders: readonly AgyApiProviderProfile[];
  readonly removingSourceKey: string | null;
  readonly onCreateNew: () => void;
  readonly onCreatePreset: (preset: SmartRoutePreset) => void;
  readonly onEditRoute: (route: SmartRouteRecord) => void;
  readonly onRemoveSource: (route: SmartRouteRecord, sourceIndex: number) => void;
  readonly onSaveRoute: (route: SmartRouteRecord, patch: { readonly priorityPreset?: SmartRoutePriorityPreset; readonly sources?: readonly SmartRouteSource[] }) => void;
}) {
  const { t } = useTranslation('providers');
  const { routes, onCreateNew, onCreatePreset, onEditRoute, onRemoveSource, onSaveRoute } = props;
  const existingNames = new Set(routes.map((r) => r.name.trim()));
  const missingPresets = SMART_ROUTE_PRESETS.filter((p) => !existingNames.has(p.name));
  return (
    <section className="mbot-sr-card" aria-label={t('routes.detailPane.routesListAria')}>
      <div className="mbot-sr-card__head">
        <div className="mbot-sr-card__title-row">
          <h4 className="mbot-sr-card__title">{t('routes.detailPane.routesCardTitle')}</h4>
          <Badge tone="neutral" size="xs">{`${routes.length}`}</Badge>
        </div>
        <Button type="button" variant="secondary" size="xs" onClick={onCreateNew}><Plus size={12} /><span>{t('routes.detailPane.newRoute')}</span></Button>
      </div>
      {routes.length === 0 ? (
        <div className="mbot-sr-list-empty">
          <span>{t('routes.detailPane.emptyRoutesHint')}</span>
          <div className="mbot-sr-quick-presets">
            {SMART_ROUTE_PRESETS.map((p) => <Button key={p.id} type="button" variant="secondary" size="xs" onClick={() => onCreatePreset(p)}><Sparkles size={11} /><span>{t('routes.detailPane.createPreset', { name: p.name })}</span></Button>)}
          </div>
        </div>
      ) : (
        <div className="mbot-sr-routes-list" role="list">
          {routes.map((route) => (
            <RouteRowItem key={route.id} route={route} availabilityCtx={props.availabilityCtx} catalog={props.catalog} claudeProviders={props.claudeProviders} agyApiProviders={props.agyApiProviders} removingSourceKey={props.removingSourceKey} onEdit={() => onEditRoute(route)} onRemoveSource={(idx) => onRemoveSource(route, idx)} onSaveRoute={onSaveRoute} />
          ))}
        </div>
      )}
      {routes.length > 0 && missingPresets.length > 0 ? (
        <div className="mbot-sr-quick-presets mbot-sr-quick-presets--inline">
          <span className="mbot-sr-presets__label">{t('routes.detailPane.quickAddPresets')}</span>
          {missingPresets.map((p) => <button key={p.id} type="button" className="mbot-sr-preset-chip" onClick={() => onCreatePreset(p)}><Plus size={11} /><span>{p.name}</span></button>)}
        </div>
      ) : null}
    </section>
  );
}

function useSmartRoutesPaneState() {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<SmartRouteRecord | null>(null);
  const [initialPreset, setInitialPreset] = useState<SmartRoutePreset | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorFeedback, setErrorFeedback] = useState<string | null>(null);
  const [removingSourceKey, setRemovingSourceKey] = useState<string | null>(null);

  const openCreate = (preset: SmartRoutePreset | null = null): void => { setEditingRoute(null); setInitialPreset(preset); setEditorOpen(true); };
  const openEdit = (route: SmartRouteRecord): void => { setEditingRoute(route); setInitialPreset(null); setEditorOpen(true); };
  const showOk = (msg: string): void => { setErrorFeedback(null); setFeedback(msg); };
  const showErr = (err: string | null): void => { if (err) setFeedback(null); setErrorFeedback(err); };
  const removeOfflineSource = async (route: SmartRouteRecord, sourceIndex: number): Promise<void> => {
    setRemovingSourceKey(`${route.id}::${sourceIndex}`);
    setErrorFeedback(null);
    try {
      const nextSources = route.sources.filter((_, idx) => idx !== sourceIndex);
      await daemonStore.upsertSmartRoute(buildSmartRoutePriorityUpsertPayload(route, { sources: nextSources }));
      setFeedback(i18n.t('providers:routes.detailPane.removedOfflineSource', { name: route.name }));
    } catch (err) {
      showErr(err instanceof Error ? err.message : i18n.t('providers:routes.detailPane.removeOfflineSourceFailed'));
    } finally {
      setRemovingSourceKey(null);
    }
  };
  const saveRouteInlinePatch = async (
    route: SmartRouteRecord,
    patch: { readonly priorityPreset?: SmartRoutePriorityPreset; readonly sources?: readonly SmartRouteSource[] },
  ): Promise<void> => {
    setErrorFeedback(null);
    try {
      await daemonStore.upsertSmartRoute(buildSmartRoutePriorityUpsertPayload(route, patch));
      setFeedback(i18n.t('providers:routes.detailPane.updatedRoute', { name: route.name }));
    } catch (err) {
      showErr(err instanceof Error ? err.message : i18n.t('providers:routes.detailPane.updateRouteFailed'));
    }
  };
  return { editorOpen, setEditorOpen, editingRoute, initialPreset, feedback, errorFeedback, removingSourceKey, openCreate, openEdit, showOk, showErr, removeOfflineSource, saveRouteInlinePatch };
}

export function SmartRoutesDetailPane(props: SmartRoutesDetailPaneProps = {}) {
  const { t } = useTranslation('providers');
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const storeAgyAccounts = useDaemonStore((s) => s.agyAccounts);
  const storeAgyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const agyStatus = useDaemonStore((s) => s.enginesStatus.agy);
  const agyAccounts = props.agyAccounts ?? storeAgyAccounts;
  const agyApiProviders = props.agyApiProviders ?? storeAgyApiProviders;
  const s = useSmartRoutesPaneState();

  const availabilityCtx = useMemo<ProviderAvailabilityContext>(() => ({ claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus, agyApiProviders }), [claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus, agyApiProviders]);
  const layout = useMemo(() => buildSmartRouteTopologyLayout(smartRoutes, modelsCatalog.models, claudeProviders, agyApiProviders, agyAccounts, availabilityCtx), [smartRoutes, modelsCatalog.models, claudeProviders, agyApiProviders, agyAccounts, availabilityCtx]);
  const routesById = useMemo(() => new Map(smartRoutes.map((r) => [r.id, r])), [smartRoutes]);

  return (
    <div className="mbot-pd-pane mbot-sr-pane" aria-label={t('routes.detailPane.paneAria')}>
      <SmartRoutesHeader />
      {s.errorFeedback ? <div className="mbot-sidebar-error" role="alert">{s.errorFeedback}</div> : null}
      {s.feedback ? <div className="mbot-eng-feedback mbot-eng-feedback--ok">{s.feedback}</div> : null}
      <section className="mbot-sr-card" aria-label={t('routes.detailPane.flowTitle')}>
        <FlowGraphHeader hasAccountsColumn={layout.hasAccountsColumn} />
        {smartRoutes.length === 0 ? <div className="mbot-sr-graph-empty">{t('routes.detailPane.emptyGraph')}</div>
          : <SmartRouteTopologyGraph layout={layout} routesById={routesById} onClickRoute={s.openEdit} />}
      </section>
      <RoutesListCard
        routes={smartRoutes} availabilityCtx={availabilityCtx} catalog={modelsCatalog.models} claudeProviders={claudeProviders}
        agyApiProviders={agyApiProviders} removingSourceKey={s.removingSourceKey}
        onCreateNew={() => s.openCreate(null)} onCreatePreset={(preset) => s.openCreate(preset)} onEditRoute={s.openEdit} onRemoveSource={(route, idx) => void s.removeOfflineSource(route, idx)} onSaveRoute={(route, patch) => void s.saveRouteInlinePatch(route, patch)}
      />
      <SmartRoutesDefaultsSection onFeedback={s.showOk} onError={s.showErr} />
      <SmartRouteEditor
        open={s.editorOpen} editingRoute={s.editingRoute} initialPreset={s.initialPreset} catalog={modelsCatalog.models}
        providers={claudeProviders} activeProviderId={activeClaudeProviderId} agyAccounts={agyAccounts} agyApiProviders={agyApiProviders} agyStatus={agyStatus}
        onClose={() => s.setEditorOpen(false)}
        onSaved={(saved) => { s.setEditorOpen(false); s.showOk(t('routes.detailPane.savedRoute', { name: saved.name, count: saved.sources.length })); }}
        onDeleted={() => { s.setEditorOpen(false); s.showOk(t('routes.detailPane.deletedRoute')); }}
      />
    </div>
  );
}
