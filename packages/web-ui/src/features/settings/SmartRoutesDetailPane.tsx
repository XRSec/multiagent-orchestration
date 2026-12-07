/**
 * Purpose: Cindy-style「智能路由」detail pane with「现在怎么走」SVG Bezier topology graph,「路由」list, and SmartRouteEditor modal.
 * Context: Rendered inside EnginesSettingsSection's right detail pane when `{ kind: 'smart-routes' }` is selected on the left rail.
 * Exports/Usage: Export SmartRoutesDetailPane from './SmartRoutesDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./smartRoutesModel.ts, ./SmartRouteEditor.tsx.
 */
import { useMemo, useState } from 'react';
import { ChevronRight, Plus, Sparkles } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { SmartRouteRecord } from '../../types/index.ts';
import { SmartRouteEditor } from './SmartRouteEditor.tsx';
import { SmartRoutesDefaultsSection } from './SmartRoutesDefaultsSection.tsx';
import {
  SMART_ROUTE_PRESETS,
  buildSmartRouteGraphLayout,
  formatRouteEffortLabel,
  type SmartRouteGraphEdge,
  type SmartRouteGraphLayout,
  type SmartRouteGraphRouteNode,
  type SmartRouteGraphSourceNode,
  type SmartRoutePreset,
} from './smartRoutesModel.ts';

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

function FlowGraphHeader() {
  return (
    <div className="mbot-sr-card__head">
      <div>
        <h4 className="mbot-sr-card__title">现在怎么走</h4>
        <p className="mbot-sr-card__desc">从左到右：走哪个路由，落到哪个来源。点路由可以修改。</p>
      </div>
      <div className="mbot-sr-legend" aria-hidden="true">
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--solid" /><span>主选</span></span>
        <span className="mbot-sr-legend__item"><span className="mbot-sr-legend__line mbot-sr-legend__line--dashed" /><span>按顺序回退</span></span>
      </div>
    </div>
  );
}

function GraphRouteColumn({
  nodes,
  height,
  routesById,
  hoveredRouteId,
  onHoverRoute,
  onClickRoute,
}: {
  readonly nodes: readonly SmartRouteGraphRouteNode[];
  readonly height: number;
  readonly routesById: ReadonlyMap<string, SmartRouteRecord>;
  readonly hoveredRouteId: string | null;
  readonly onHoverRoute: (routeId: string | null) => void;
  readonly onClickRoute: (route: SmartRouteRecord) => void;
}) {
  return (
    <div className="mbot-sr-graph__col" style={{ height: `${height}px` }}>
      {nodes.map((node) => {
        const route = routesById.get(node.routeId);
        const active = hoveredRouteId === node.routeId;
        return (
          <button
            key={node.routeId}
            type="button"
            className={`mbot-sr-graph-node mbot-sr-graph-node--route${active ? ' mbot-sr-graph-node--active' : ''}`}
            style={{ top: `${node.y}px`, height: `${node.height}px` }}
            onMouseEnter={() => onHoverRoute(node.routeId)}
            onMouseLeave={() => onHoverRoute(null)}
            onFocus={() => onHoverRoute(node.routeId)}
            onBlur={() => onHoverRoute(null)}
            onClick={() => { if (route) onClickRoute(route); }}
          >
            <span className="mbot-sr-graph-node__title"><Sparkles size={12} className="mbot-sr-sparkle" /><span>{node.name}</span></span>
            <span className="mbot-sr-graph-node__meta">{`${node.sourceCount} 个来源`}</span>
          </button>
        );
      })}
    </div>
  );
}

function GraphEdgeCanvas({
  edges,
  width,
  height,
  hoveredRouteId,
}: {
  readonly edges: readonly SmartRouteGraphEdge[];
  readonly width: number;
  readonly height: number;
  readonly hoveredRouteId: string | null;
}) {
  return (
    <svg className="mbot-sr-graph__svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ height: `${height}px` }} aria-hidden="true">
      {edges.map((edge) => {
        const highlighted = hoveredRouteId === edge.routeId;
        const dimmed = hoveredRouteId !== null && !highlighted;
        const cls = [
          'mbot-sr-edge',
          edge.isPrimary ? 'mbot-sr-edge--primary' : 'mbot-sr-edge--fallback',
          highlighted ? 'mbot-sr-edge--active' : '',
          dimmed ? 'mbot-sr-edge--dimmed' : '',
        ].filter(Boolean).join(' ');
        return <path key={edge.id} d={edge.pathD} className={cls} vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

function GraphSourceColumn({
  nodes,
  height,
  hoveredRouteId,
  highlightedSources,
}: {
  readonly nodes: readonly SmartRouteGraphSourceNode[];
  readonly height: number;
  readonly hoveredRouteId: string | null;
  readonly highlightedSources: ReadonlySet<string>;
}) {
  return (
    <div className="mbot-sr-graph__col" style={{ height: `${height}px` }}>
      {nodes.map((node) => {
        const highlighted = highlightedSources.has(node.key);
        const dimmed = hoveredRouteId !== null && !highlighted;
        return (
          <div
            key={node.key}
            className={`mbot-sr-graph-node mbot-sr-graph-node--source${highlighted ? ' mbot-sr-graph-node--active' : ''}${dimmed ? ' mbot-sr-graph-node--dimmed' : ''}`}
            style={{ top: `${node.y}px`, height: `${node.height}px` }}
          >
            <span className="mbot-sr-graph-node__title">
              <span className={`mbot-sr-source-pill mbot-sr-source-pill--${node.badgeKind}`}>{node.providerLabel}</span>
              <span className="mbot-sr-graph-node__model">{node.modelLabel}</span>
            </span>
            <span className="mbot-sr-graph-node__meta">
              <span className="mbot-sr-graph-node__model-id">{node.modelId}</span>
              {node.effortLevel ? (
                <span className="mbot-sr-effort-tag">{`思考:${formatRouteEffortLabel(node.effortLevel)}`}</span>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function SmartRouteFlowGraph({
  layout,
  routesById,
  hoveredRouteId,
  onHoverRoute,
  onClickRoute,
}: {
  readonly layout: SmartRouteGraphLayout;
  readonly routesById: ReadonlyMap<string, SmartRouteRecord>;
  readonly hoveredRouteId: string | null;
  readonly onHoverRoute: (routeId: string | null) => void;
  readonly onClickRoute: (route: SmartRouteRecord) => void;
}) {
  const highlightedSources = useMemo(() => {
    if (!hoveredRouteId) return new Set<string>();
    return new Set(layout.edges.filter((e) => e.routeId === hoveredRouteId).map((e) => e.sourceKey));
  }, [layout.edges, hoveredRouteId]);

  return (
    <div className="mbot-sr-graph-wrap">
      <div className="mbot-sr-graph-cols-head"><span>自定义路由</span><span /><span>来源</span></div>
      <div className="mbot-sr-graph" style={{ height: `${layout.height}px` }}>
        <GraphRouteColumn nodes={layout.routeNodes} height={layout.height} routesById={routesById} hoveredRouteId={hoveredRouteId} onHoverRoute={onHoverRoute} onClickRoute={onClickRoute} />
        <GraphEdgeCanvas edges={layout.edges} width={layout.width} height={layout.height} hoveredRouteId={hoveredRouteId} />
        <GraphSourceColumn nodes={layout.sourceNodes} height={layout.height} hoveredRouteId={hoveredRouteId} highlightedSources={highlightedSources} />
      </div>
    </div>
  );
}

function RouteRowItem({ route, onEdit }: { readonly route: SmartRouteRecord; readonly onEdit: () => void }) {
  const primaryEffort = route.sources[0]?.effortLevel;
  const customEffortCount = route.sources.filter((s) => Boolean(s.effortLevel)).length;
  return (
    <button type="button" className="mbot-sr-route-row" onClick={onEdit}>
      <span className="mbot-sr-route-row__left">
        <span className="mbot-sr-route-row__icon" aria-hidden="true"><Sparkles size={13} /></span>
        <span className="mbot-sr-route-row__name">{route.name}</span>
        {route.description ? <span className="mbot-sr-route-row__desc">{route.description}</span> : null}
      </span>
      <span className="mbot-sr-route-row__right">
        {primaryEffort ? (
          <Badge tone="info" size="xs">{`思考 ${formatRouteEffortLabel(primaryEffort)}`}</Badge>
        ) : customEffortCount > 0 ? (
          <Badge tone="neutral" size="xs">{`${customEffortCount} 源设思考`}</Badge>
        ) : null}
        <span className="mbot-sr-route-row__count">{`${route.sources.length} 个来源 · 按顺序用`}</span>
        <ChevronRight size={14} className="mbot-sr-route-row__chevron" />
      </span>
    </button>
  );
}

function RoutesListCard({
  routes,
  onCreateNew,
  onCreatePreset,
  onEditRoute,
}: {
  readonly routes: readonly SmartRouteRecord[];
  readonly onCreateNew: () => void;
  readonly onCreatePreset: (preset: SmartRoutePreset) => void;
  readonly onEditRoute: (route: SmartRouteRecord) => void;
}) {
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
            {SMART_ROUTE_PRESETS.map((p) => (
              <Button key={p.id} type="button" variant="secondary" size="xs" onClick={() => onCreatePreset(p)}>
                <Sparkles size={11} /><span>{`创建「${p.name}」`}</span>
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <div className="mbot-sr-routes-list" role="list">
          {routes.map((route) => <RouteRowItem key={route.id} route={route} onEdit={() => onEditRoute(route)} />)}
        </div>
      )}
      {routes.length > 0 && missingPresets.length > 0 ? (
        <div className="mbot-sr-quick-presets mbot-sr-quick-presets--inline">
          <span className="mbot-sr-presets__label">快速添加推荐路由：</span>
          {missingPresets.map((p) => (
            <button key={p.id} type="button" className="mbot-sr-preset-chip" onClick={() => onCreatePreset(p)}><Plus size={11} /><span>{p.name}</span></button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function SmartRoutesDetailPane() {
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);

  const [hoveredRouteId, setHoveredRouteId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<SmartRouteRecord | null>(null);
  const [initialPreset, setInitialPreset] = useState<SmartRoutePreset | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorFeedback, setErrorFeedback] = useState<string | null>(null);

  const layout = useMemo(() => buildSmartRouteGraphLayout(smartRoutes, modelsCatalog.models, claudeProviders), [smartRoutes, modelsCatalog.models, claudeProviders]);
  const routesById = useMemo(() => new Map(smartRoutes.map((r) => [r.id, r])), [smartRoutes]);
  const openCreate = (preset: SmartRoutePreset | null = null): void => { setEditingRoute(null); setInitialPreset(preset); setEditorOpen(true); };
  const openEdit = (route: SmartRouteRecord): void => { setEditingRoute(route); setInitialPreset(null); setEditorOpen(true); };

  return (
    <div className="mbot-pd-pane mbot-sr-pane" aria-label="智能路由配置">
      <SmartRoutesHeader />
      {errorFeedback ? <div className="mbot-sidebar-error" role="alert">{errorFeedback}</div> : null}
      {feedback ? <div className="mbot-eng-feedback mbot-eng-feedback--ok">{feedback}</div> : null}
      <section className="mbot-sr-card" aria-label="现在怎么走">
        <FlowGraphHeader />
        {smartRoutes.length === 0 ? (
          <div className="mbot-sr-graph-empty">暂无路由连线。点击「新建路由」或下方推荐预设（如「伙伴模型」「辅助模型」）后，这里会实时展示路由到来源的顺序连接图。</div>
        ) : (
          <SmartRouteFlowGraph layout={layout} routesById={routesById} hoveredRouteId={hoveredRouteId} onHoverRoute={setHoveredRouteId} onClickRoute={openEdit} />
        )}
      </section>
      <RoutesListCard routes={smartRoutes} onCreateNew={() => openCreate(null)} onCreatePreset={(preset) => openCreate(preset)} onEditRoute={openEdit} />
      <SmartRoutesDefaultsSection
        onFeedback={(msg) => { setErrorFeedback(null); setFeedback(msg); }}
        onError={(err) => { if (err) setFeedback(null); setErrorFeedback(err); }}
      />
      <SmartRouteEditor open={editorOpen} editingRoute={editingRoute} initialPreset={initialPreset} catalog={modelsCatalog.models} providers={claudeProviders} onClose={() => setEditorOpen(false)} onSaved={(saved) => { setEditorOpen(false); setErrorFeedback(null); setFeedback(`已保存智能路由「${saved.name}」（${saved.sources.length} 个来源）。`); }} onDeleted={() => { setEditorOpen(false); setErrorFeedback(null); setFeedback('已删除智能路由。'); }} />
    </div>
  );
}
