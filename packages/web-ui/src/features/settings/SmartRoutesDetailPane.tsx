/**
 * Purpose: Cindy-style「智能路由」detail pane with 3-column SmartRouteTopologyGraph, inline「试一下」dry-run preview, and SmartRouteEditor modal.
 * Context: Rendered inside EnginesSettingsSection's right detail pane when `{ kind: 'smart-routes' }` is selected on the left rail.
 * Exports/Usage: Export SmartRoutesDetailPane from './SmartRoutesDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SmartRouteTopologyGraph.tsx, ./SmartRouteDryRunPanel.tsx, ./SmartRouteEditor.tsx.
 */
import { useMemo, useState } from 'react';
import { ChevronRight, Play, Plus, Sparkles } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  SmartRouteRecord,
  SmartRouteSource,
} from '../../types/index.ts';
import { SmartRouteDryRunCard, useSmartRouteDryRun } from './SmartRouteDryRunPanel.tsx';
import { SmartRouteEditor } from './SmartRouteEditor.tsx';
import { SmartRoutesDefaultsSection } from './SmartRoutesDefaultsSection.tsx';
import { SmartRouteTopologyGraph } from './SmartRouteTopologyGraph.tsx';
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
  buildSmartRouteUpsertPayload,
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
  return (
    <div className="mbot-sr-head">
      <div className="mbot-sr-head__title-row">
        <span className="mbot-sr-head__icon" aria-hidden="true"><Sparkles size={15} /></span>
        <h3 className="mbot-pd-head__title">智能路由</h3>
      </div>
      <p className="mbot-sr-head__desc">
        把模型供应商里已有的几个来源合成一个可选项。选模型时在「智能路由」里选它，由 MBot 决定这次用哪个来源。
      </p>
    </div>
  );
}

function FlowGraphHeader({ hasAccountsColumn }: { readonly hasAccountsColumn: boolean }) {
  return (
    <div className="mbot-sr-card__head">
      <div>
        <h4 className="mbot-sr-card__title">现在怎么走</h4>
        <p className="mbot-sr-card__desc">
          {hasAccountsColumn
            ? '从左到右：路由 → 来源 → 账号池。悬停任意节点高亮整条链路，点路由可编辑。'
            : '从左到右：走哪个路由，落到哪个来源。点路由可以修改。'}
        </p>
      </div>
      <div className="mbot-sr-legend" aria-hidden="true">
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--solid" /><span>主选</span></span>
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--dashed" /><span>备用 / 回退</span></span>
      </div>
    </div>
  );
}

function RouteTierPills({ route }: { readonly route: SmartRouteRecord }) {
  if (route.strategy !== 'auto' || route.sources.length === 0) return null;
  return (
    <span className="mbot-sr-route-row__tiers" aria-label="来源档位">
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
      statusLabel: deleted ? '供应商已删除' : formatSourceOfflineLabel(availability),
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
              aria-label={`从路由「${route.name}」移除失效来源 ${item.source.modelId}`}
              disabled={removingSourceKey !== null}
              onClick={() => onRemoveSource(item.index)}
            >
              {busyThis ? '移除中...' : '移除'}
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function RouteRowItem({
  route, availabilityCtx, catalog = [], claudeProviders = [], agyApiProviders = [], removingSourceKey = null, onEdit, onRemoveSource,
}: {
  readonly route: SmartRouteRecord;
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly catalog?: readonly CatalogModelEntry[];
  readonly claudeProviders?: readonly ClaudeProviderProfile[];
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
  readonly removingSourceKey?: string | null;
  readonly onEdit: () => void;
  readonly onRemoveSource?: (sourceIndex: number) => void;
}) {
  const strategy = route.strategy === 'auto' ? 'auto' : 'ordered';
  const primaryEffort = route.sources[0]?.effortLevel;
  const customEffortCount = route.sources.filter((s) => Boolean(s.effortLevel)).length;
  const availSummary = summarizeRouteAvailability(route.sources, availabilityCtx);
  const unavailableItems = collectUnavailableRouteSources(route, availabilityCtx, catalog, claudeProviders, agyApiProviders);
  const dryRun = useSmartRouteDryRun(route.id, `${route.updatedAt}::${strategy}::${route.sources.map((s) => `${buildSourceKey(s)}:${s.tier ?? ''}`).join(',')}`);
  const handleRemove = (idx: number) => {
    if (onRemoveSource) { onRemoveSource(idx); return; }
    void daemonStore.upsertSmartRoute(buildSmartRouteUpsertPayload(route.id, route.name, route.description ?? '', strategy, route.sources.filter((_, i) => i !== idx)));
  };
  return (
    <div className="mbot-sr-route-item" role="listitem">
      <div className="mbot-sr-route-row-shell">
        <button type="button" className="mbot-sr-route-row-trigger" onClick={onEdit}>
          <span className="mbot-sr-route-row__left">
            <span className="mbot-sr-route-row__icon" aria-hidden="true"><Sparkles size={13} /></span>
            <span className="mbot-sr-route-row__name">{route.name}</span>
            <span className={`mbot-srt-tag mbot-srt-tag--${strategy}`}>{formatSmartRouteStrategyLabel(strategy)}</span>
            {route.description ? <span className="mbot-sr-route-row__desc">{route.description}</span> : null}
          </span>
          <span className="mbot-sr-route-row__right">
            <RouteTierPills route={route} />
            {availSummary.summaryLabel ? <span className="mbot-sr-route-offline-meta">{availSummary.summaryLabel}</span> : null}
            {primaryEffort ? <Badge tone="info" size="xs">{`思考 ${formatRouteEffortLabel(primaryEffort)}`}</Badge>
              : customEffortCount > 0 ? <Badge tone="neutral" size="xs">{`${customEffortCount} 源设思考`}</Badge> : null}
            <span className="mbot-sr-route-row__count">{`${route.sources.length} 个来源`}</span>
            <ChevronRight size={14} className="mbot-sr-route-row__chevron" />
          </span>
        </button>
        <button type="button" className="mbot-sr-try-btn" disabled={dryRun.loading} aria-label={`试一下 ${route.name}`} onClick={() => void dryRun.run()}>
          <Play size={11} /><span>{dryRun.loading ? '试算中...' : '试一下'}</span>
        </button>
      </div>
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
}) {
  const { routes, onCreateNew, onCreatePreset, onEditRoute, onRemoveSource } = props;
  const existingNames = new Set(routes.map((r) => r.name.trim()));
  const missingPresets = SMART_ROUTE_PRESETS.filter((p) => !existingNames.has(p.name));
  return (
    <section className="mbot-sr-card" aria-label="智能路由列表">
      <div className="mbot-sr-card__head">
        <div className="mbot-sr-card__title-row">
          <h4 className="mbot-sr-card__title">路由</h4>
          <Badge tone="neutral" size="xs">{`${routes.length}`}</Badge>
        </div>
        <Button type="button" variant="secondary" size="xs" onClick={onCreateNew}><Plus size={12} /><span>新建路由</span></Button>
      </div>
      {routes.length === 0 ? (
        <div className="mbot-sr-list-empty">
          <span>暂无自定义路由，可快速创建推荐路由或新建自定义路由：</span>
          <div className="mbot-sr-quick-presets">
            {SMART_ROUTE_PRESETS.map((p) => <Button key={p.id} type="button" variant="secondary" size="xs" onClick={() => onCreatePreset(p)}><Sparkles size={11} /><span>{`创建「${p.name}」`}</span></Button>)}
          </div>
        </div>
      ) : (
        <div className="mbot-sr-routes-list" role="list">
          {routes.map((route) => (
            <RouteRowItem key={route.id} route={route} availabilityCtx={props.availabilityCtx} catalog={props.catalog} claudeProviders={props.claudeProviders} agyApiProviders={props.agyApiProviders} removingSourceKey={props.removingSourceKey} onEdit={() => onEditRoute(route)} onRemoveSource={(idx) => onRemoveSource(route, idx)} />
          ))}
        </div>
      )}
      {routes.length > 0 && missingPresets.length > 0 ? (
        <div className="mbot-sr-quick-presets mbot-sr-quick-presets--inline">
          <span className="mbot-sr-presets__label">快速添加推荐路由：</span>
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
      const strategy = route.strategy === 'auto' ? 'auto' : 'ordered';
      const nextSources = route.sources.filter((_, idx) => idx !== sourceIndex);
      await daemonStore.upsertSmartRoute(buildSmartRouteUpsertPayload(route.id, route.name, route.description ?? '', strategy, nextSources));
      setFeedback(`已从路由「${route.name}」移除失效来源。`);
    } catch (err) {
      showErr(err instanceof Error ? err.message : '移除失效来源失败。');
    } finally {
      setRemovingSourceKey(null);
    }
  };
  return { editorOpen, setEditorOpen, editingRoute, initialPreset, feedback, errorFeedback, removingSourceKey, openCreate, openEdit, showOk, showErr, removeOfflineSource };
}

export function SmartRoutesDetailPane(props: SmartRoutesDetailPaneProps = {}) {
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
    <div className="mbot-pd-pane mbot-sr-pane" aria-label="智能路由配置">
      <SmartRoutesHeader />
      {s.errorFeedback ? <div className="mbot-sidebar-error" role="alert">{s.errorFeedback}</div> : null}
      {s.feedback ? <div className="mbot-eng-feedback mbot-eng-feedback--ok">{s.feedback}</div> : null}
      <section className="mbot-sr-card" aria-label="现在怎么走">
        <FlowGraphHeader hasAccountsColumn={layout.hasAccountsColumn} />
        {smartRoutes.length === 0 ? <div className="mbot-sr-graph-empty">暂无路由连线。点击「新建路由」或下方推荐预设（如「伙伴模型」「辅助模型」）后，这里会实时展示路由到来源的连接拓扑图。</div>
          : <SmartRouteTopologyGraph layout={layout} routesById={routesById} onClickRoute={s.openEdit} />}
      </section>
      <RoutesListCard
        routes={smartRoutes} availabilityCtx={availabilityCtx} catalog={modelsCatalog.models} claudeProviders={claudeProviders}
        agyApiProviders={agyApiProviders} removingSourceKey={s.removingSourceKey}
        onCreateNew={() => s.openCreate(null)} onCreatePreset={(preset) => s.openCreate(preset)} onEditRoute={s.openEdit} onRemoveSource={(route, idx) => void s.removeOfflineSource(route, idx)}
      />
      <SmartRoutesDefaultsSection onFeedback={s.showOk} onError={s.showErr} />
      <SmartRouteEditor
        open={s.editorOpen} editingRoute={s.editingRoute} initialPreset={s.initialPreset} catalog={modelsCatalog.models}
        providers={claudeProviders} activeProviderId={activeClaudeProviderId} agyAccounts={agyAccounts} agyApiProviders={agyApiProviders} agyStatus={agyStatus}
        onClose={() => s.setEditorOpen(false)}
        onSaved={(saved) => { s.setEditorOpen(false); s.showOk(`已保存智能路由「${saved.name}」（${saved.sources.length} 个来源）。`); }}
        onDeleted={() => { s.setEditorOpen(false); s.showOk('已删除智能路由。'); }}
      />
    </div>
  );
}
