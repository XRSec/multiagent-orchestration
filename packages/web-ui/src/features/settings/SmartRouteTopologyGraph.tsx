/**
 * Purpose: Cindy-aligned 3-column SmartRouteTopologyGraph (Route -> Source -> Account) with SVG Bezier curves and full-chain hover/focus highlight.
 * Context: Rendered inside SmartRoutesDetailPane's topology card; collapses cleanly to 2 columns when no AGY OAuth accounts exist.
 * Exports/Usage: Export SmartRouteTopologyGraph from './SmartRouteTopologyGraph.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./smartRoutesModel.ts, ./smartRouteTopologyModel.ts, ./smartRouteTopology.css.
 */
import { useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SmartRouteRecord } from '../../types/index.ts';
import { formatRouteEffortLabel } from './smartRoutesModel.ts';
import {
  computeConnectedNodeIds,
  type ConnectedTopologyHighlight,
  type SmartRouteTopologyAccountEdge,
  type SmartRouteTopologyAccountNode,
  type SmartRouteTopologyLayout,
  type SmartRouteTopologyRouteEdge,
  type SmartRouteTopologyRouteNode,
  type SmartRouteTopologySourceNode,
} from './smartRouteTopologyModel.ts';
import './smartRouteTopology.css';

export interface SmartRouteTopologyGraphProps {
  readonly layout: SmartRouteTopologyLayout;
  readonly routesById: ReadonlyMap<string, SmartRouteRecord>;
  readonly onClickRoute: (route: SmartRouteRecord) => void;
}

function getNodeHighlightClasses(
  nodeId: string,
  hasHover: boolean,
  highlight: ConnectedTopologyHighlight,
): string {
  if (!hasHover) return '';
  return highlight.nodeIds.has(nodeId) ? ' mbot-srt-node--active' : ' mbot-srt-dimmed';
}

function RouteNodeButton({
  node,
  route,
  hasHover,
  highlight,
  onHoverNode,
  onClickRoute,
}: {
  readonly node: SmartRouteTopologyRouteNode;
  readonly route: SmartRouteRecord | undefined;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
  readonly onHoverNode: (nodeId: string | null) => void;
  readonly onClickRoute: (route: SmartRouteRecord) => void;
}) {
  const { t } = useTranslation('providers');
  const cls = `mbot-srt-node mbot-srt-node--route${getNodeHighlightClasses(node.id, hasHover, highlight)}`;
  return (
    <button
      type="button"
      className={cls}
      style={{ top: `${node.y}px`, height: `${node.height}px` }}
      onMouseEnter={() => onHoverNode(node.id)}
      onMouseLeave={() => onHoverNode(null)}
      onFocus={() => onHoverNode(node.id)}
      onBlur={() => onHoverNode(null)}
      onClick={() => { if (route) onClickRoute(route); }}
    >
      <span className="mbot-srt-node__title">
        <span className="mbot-srt-node__title-main">
          <Sparkles size={12} className="mbot-sr-sparkle" />
          <span className="mbot-srt-node__model">{node.name}</span>
        </span>
        <span className={`mbot-srt-tag mbot-srt-tag--${node.strategy}`}>{node.strategyLabel}</span>
      </span>
      <span className="mbot-srt-node__meta">
        {node.offlineSummary ? (
          <span className="mbot-sr-route-offline-meta">{node.offlineSummary}</span>
        ) : (
          <span className="mbot-srt-node__meta-text">{t('routes.topology.sourceCount', { count: node.sourceCount })}</span>
        )}
      </span>
    </button>
  );
}

function RouteColumn({
  nodes,
  height,
  routesById,
  hasHover,
  highlight,
  onHoverNode,
  onClickRoute,
}: {
  readonly nodes: readonly SmartRouteTopologyRouteNode[];
  readonly height: number;
  readonly routesById: ReadonlyMap<string, SmartRouteRecord>;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
  readonly onHoverNode: (nodeId: string | null) => void;
  readonly onClickRoute: (route: SmartRouteRecord) => void;
}) {
  return (
    <div className="mbot-srt-col" style={{ height: `${height}px` }}>
      {nodes.map((node) => (
        <RouteNodeButton
          key={node.id} node={node} route={routesById.get(node.routeId)}
          hasHover={hasHover} highlight={highlight} onHoverNode={onHoverNode} onClickRoute={onClickRoute}
        />
      ))}
    </div>
  );
}

function RouteEdgeLayer({
  edges,
  width,
  height,
  hasHover,
  highlight,
}: {
  readonly edges: readonly SmartRouteTopologyRouteEdge[];
  readonly width: number;
  readonly height: number;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
}) {
  const ordered = useMemo(() => {
    if (!hasHover) return edges;
    const base = edges.filter((e) => !highlight.edgeIds.has(e.id));
    const active = edges.filter((e) => highlight.edgeIds.has(e.id));
    return [...base, ...active];
  }, [edges, hasHover, highlight]);

  return (
    <svg className="mbot-srt-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ height: `${height}px` }} aria-hidden="true">
      {ordered.map((edge) => {
        const active = hasHover && highlight.edgeIds.has(edge.id);
        const dimmed = hasHover && !active;
        const cls = [
          'mbot-srt-edge',
          edge.isPrimary ? 'mbot-srt-edge--primary' : 'mbot-srt-edge--fallback',
          active ? 'mbot-srt-edge--active' : '',
          dimmed ? 'mbot-srt-dimmed' : '',
          edge.isOffline ? 'mbot-srt-edge--offline' : '',
        ].filter(Boolean).join(' ');
        return <path key={edge.id} d={edge.pathD} className={cls} vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

function SourceNodeCard({
  node,
  hasHover,
  highlight,
  onHoverNode,
}: {
  readonly node: SmartRouteTopologySourceNode;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
  readonly onHoverNode: (nodeId: string | null) => void;
}) {
  const { t } = useTranslation('providers');
  const offline = !node.available;
  const cls = [
    'mbot-srt-node mbot-srt-node--interactive',
    getNodeHighlightClasses(node.id, hasHover, highlight).trim(),
    offline ? 'mbot-srt-offline' : '',
  ].filter(Boolean).join(' ');
  return (
    <div
      tabIndex={0}
      className={cls}
      style={{ top: `${node.y}px`, height: `${node.height}px` }}
      onMouseEnter={() => onHoverNode(node.id)}
      onMouseLeave={() => onHoverNode(null)}
      onFocus={() => onHoverNode(node.id)}
      onBlur={() => onHoverNode(null)}
    >
      <span className="mbot-srt-node__title">
        <span className="mbot-srt-node__title-main">
          <span className={`mbot-sr-source-pill mbot-sr-source-pill--${node.badgeKind}${offline ? ' mbot-sr-source-pill--offline' : ''}`}>{node.providerLabel}</span>
          <span className="mbot-srt-node__model">{node.modelLabel}</span>
        </span>
        <span className={`mbot-srt-tag mbot-srt-tag--tier-${node.tier}`}>{node.tierLabel}</span>
      </span>
      <span className="mbot-srt-node__meta">
        <span className="mbot-srt-node__meta-text">{node.modelId}</span>
        {offline && node.offlineLabel ? <span className="mbot-sr-effort-tag mbot-sr-badge--offline">{node.offlineLabel}</span> : null}
        {node.effortLevel ? <span className="mbot-sr-effort-tag">{t('routes.topology.thinkingTag', { effort: formatRouteEffortLabel(node.effortLevel) })}</span> : null}
      </span>
    </div>
  );
}

function SourceColumn({
  nodes,
  height,
  hasHover,
  highlight,
  onHoverNode,
}: {
  readonly nodes: readonly SmartRouteTopologySourceNode[];
  readonly height: number;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
  readonly onHoverNode: (nodeId: string | null) => void;
}) {
  return (
    <div className="mbot-srt-col" style={{ height: `${height}px` }}>
      {nodes.map((node) => (
        <SourceNodeCard key={node.id} node={node} hasHover={hasHover} highlight={highlight} onHoverNode={onHoverNode} />
      ))}
    </div>
  );
}

function AccountEdgeLayer({
  edges,
  width,
  height,
  hasHover,
  highlight,
}: {
  readonly edges: readonly SmartRouteTopologyAccountEdge[];
  readonly width: number;
  readonly height: number;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
}) {
  const ordered = useMemo(() => {
    if (!hasHover) return edges;
    const base = edges.filter((e) => !highlight.edgeIds.has(e.id));
    const active = edges.filter((e) => highlight.edgeIds.has(e.id));
    return [...base, ...active];
  }, [edges, hasHover, highlight]);

  return (
    <svg className="mbot-srt-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ height: `${height}px` }} aria-hidden="true">
      {ordered.map((edge) => {
        const active = hasHover && highlight.edgeIds.has(edge.id);
        const dimmed = hasHover && !active;
        const cls = [
          'mbot-srt-edge mbot-srt-edge--pool',
          active ? 'mbot-srt-edge--active' : '',
          dimmed ? 'mbot-srt-dimmed' : '',
          edge.isOffline ? 'mbot-srt-edge--offline' : '',
        ].filter(Boolean).join(' ');
        return <path key={edge.id} d={edge.pathD} className={cls} vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

function AccountColumn({
  nodes,
  height,
  hasHover,
  highlight,
  onHoverNode,
}: {
  readonly nodes: readonly SmartRouteTopologyAccountNode[];
  readonly height: number;
  readonly hasHover: boolean;
  readonly highlight: ConnectedTopologyHighlight;
  readonly onHoverNode: (nodeId: string | null) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-srt-col" style={{ height: `${height}px` }}>
      {nodes.map((node) => {
        const offline = !node.enabled || node.statusTone !== 'ready';
        const cls = [
          'mbot-srt-node mbot-srt-node--interactive',
          getNodeHighlightClasses(node.id, hasHover, highlight).trim(),
          offline ? 'mbot-srt-offline' : '',
        ].filter(Boolean).join(' ');
        const quotaLabel = node.remainingPercent !== null
          ? t('routes.dryRun.remainingShort', { percent: Math.round(node.remainingPercent) })
          : t('routes.topology.quotaUnknown');
        return (
          <div
            key={node.id}
            tabIndex={0}
            className={cls}
            style={{ top: `${node.y}px`, height: `${node.height}px` }}
            onMouseEnter={() => onHoverNode(node.id)}
            onMouseLeave={() => onHoverNode(null)}
            onFocus={() => onHoverNode(node.id)}
            onBlur={() => onHoverNode(null)}
          >
            <span className="mbot-srt-node__title">
              <span className="mbot-srt-node__model">{node.label}</span>
              <span className={`mbot-srt-tag mbot-srt-pool-status--${node.statusTone}`}>{node.statusLabel}</span>
            </span>
            <span className="mbot-srt-node__meta">
              <span className={`mbot-srt-quota mbot-srt-quota--${node.quotaTone}`}>{quotaLabel}</span>
              {node.activeLeases > 0 ? <span className="mbot-srt-node__meta-text">{t('routes.topology.activeLeases', { count: node.activeLeases })}</span> : null}
              {node.subLabel ? <span className="mbot-srt-node__meta-text">{node.subLabel}</span> : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function SmartRouteTopologyGraph({ layout, routesById, onClickRoute }: SmartRouteTopologyGraphProps) {
  const { t } = useTranslation('providers');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const highlight = useMemo(() => computeConnectedNodeIds(hoveredNodeId, layout), [hoveredNodeId, layout]);
  const hasHover = hoveredNodeId !== null;
  const colMode = layout.hasAccountsColumn ? '3col' : '2col';

  return (
    <div className="mbot-srt-graph-wrap">
      <div className={`mbot-srt-cols-head mbot-srt-cols-head--${colMode}`}>
        <span>{t('routes.topology.colRoute')}</span><span /><span>{t('routes.topology.colSource')}</span>
        {layout.hasAccountsColumn ? <><span /><span>{t('routes.topology.colAccount')}</span></> : null}
      </div>
      <div className={`mbot-srt-graph mbot-srt-graph--${colMode}`} style={{ height: `${layout.height}px` }}>
        <RouteColumn nodes={layout.routes} height={layout.height} routesById={routesById} hasHover={hasHover} highlight={highlight} onHoverNode={setHoveredNodeId} onClickRoute={onClickRoute} />
        <RouteEdgeLayer edges={layout.edgesRouteToSource} width={layout.svgWidth} height={layout.height} hasHover={hasHover} highlight={highlight} />
        <SourceColumn nodes={layout.sources} height={layout.height} hasHover={hasHover} highlight={highlight} onHoverNode={setHoveredNodeId} />
        {layout.hasAccountsColumn ? (
          <>
            <AccountEdgeLayer edges={layout.edgesSourceToAccount} width={layout.svgWidth} height={layout.height} hasHover={hasHover} highlight={highlight} />
            <AccountColumn nodes={layout.accounts} height={layout.height} hasHover={hasHover} highlight={highlight} onHoverNode={setHoveredNodeId} />
          </>
        ) : null}
      </div>
    </div>
  );
}
