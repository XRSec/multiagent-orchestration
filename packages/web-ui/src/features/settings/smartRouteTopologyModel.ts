/**
 * Purpose: Pure, DOM-free Track T32 topology graph layout, tier/strategy controls, and bidirectional chain-highlight helpers for Smart Routes.
 * Context: Powers SmartRouteTopologyGraph, SmartRouteStrategyControls, SmartRouteEditor, SmartRoutesDetailPane, and t32 unit tests.
 * Exports/Usage: Export computeTightestAccountQuotaPercent, formatAgyAccountPoolStatus, buildSmartRouteTopologyLayout, computeConnectedNodeIds, and tier/upsert helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./providerAvailability.ts, ./smartRoutesModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  EffortLevel,
  HarnessId,
  SmartRouteRecord,
  SmartRouteSource,
  SmartRouteSourceTier,
  SmartRouteStrategy,
  UpsertSmartRouteInput,
} from '../../types/index.ts';
import {
  getSmartRouteSourceAvailability,
  inferDefaultSmartRouteSourceTier,
  summarizeRouteAvailability,
  type ProviderAvailabilityContext,
  type SmartRouteSourceAvailability,
} from './providerAvailability.ts';
import { buildSourceKey, resolveSourceBadgeKind, resolveSourceModelLabel, type SourceBadgeKind } from './smartRoutesModel.ts';

export type AgyPoolStatusTone = 'ready' | 'cooldown' | 'paused' | 'warning';
export type QuotaTone = 'neutral' | 'warn' | 'danger';

export interface SmartRouteTopologyRouteNode {
  readonly id: string;
  readonly routeId: string;
  readonly name: string;
  readonly strategy: SmartRouteStrategy;
  readonly strategyLabel: string;
  readonly sourceCount: number;
  readonly offlineCount: number;
  readonly offlineSummary: string | null;
  readonly x: number;
  readonly y: number;
  readonly centerY: number;
  readonly height: number;
}

export interface SmartRouteTopologySourceNode {
  readonly id: string;
  readonly key: string;
  readonly engine: HarnessId;
  readonly providerId?: string;
  readonly providerLabel: string;
  readonly modelLabel: string;
  readonly modelId: string;
  readonly badgeKind: SourceBadgeKind;
  readonly effortLevel?: EffortLevel;
  readonly tier: SmartRouteSourceTier;
  readonly tierLabel: string;
  readonly available: boolean;
  readonly offlineLabel: string | null;
  readonly isAgyOAuthPool: boolean;
  readonly x: number;
  readonly y: number;
  readonly centerY: number;
  readonly height: number;
}

export interface SmartRouteTopologyAccountNode {
  readonly id: string;
  readonly accountId: string;
  readonly label: string;
  readonly subLabel: string | null;
  readonly status: AntigravityAccountSummary['status'];
  readonly statusLabel: string;
  readonly statusTone: AgyPoolStatusTone;
  readonly remainingPercent: number | null;
  readonly quotaTone: QuotaTone;
  readonly enabled: boolean;
  readonly activeLeases: number;
  readonly isDefault: boolean;
  readonly x: number;
  readonly y: number;
  readonly centerY: number;
  readonly height: number;
}

export interface SmartRouteTopologyRouteEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly routeId: string;
  readonly sourceKey: string;
  readonly order: number;
  readonly isPrimary: boolean;
  readonly isOffline: boolean;
  readonly tier: SmartRouteSourceTier;
  readonly tierLabel: string;
  readonly pathD: string;
}

export interface SmartRouteTopologyAccountEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly sourceKey: string;
  readonly accountId: string;
  readonly isOffline: boolean;
  readonly pathD: string;
}

export interface SmartRouteTopologyLayout {
  readonly routes: readonly SmartRouteTopologyRouteNode[];
  readonly sources: readonly SmartRouteTopologySourceNode[];
  readonly accounts: readonly SmartRouteTopologyAccountNode[];
  readonly edgesRouteToSource: readonly SmartRouteTopologyRouteEdge[];
  readonly edgesSourceToAccount: readonly SmartRouteTopologyAccountEdge[];
  readonly hasAccountsColumn: boolean;
  readonly svgWidth: number;
  readonly height: number;
}

export interface ConnectedTopologyHighlight {
  readonly nodeIds: ReadonlySet<string>;
  readonly edgeIds: ReadonlySet<string>;
}

const NODE_HEIGHT = 58;
const NODE_GAP = 10;
const GRAPH_PAD_Y = 8;
const GRAPH_SVG_WIDTH = 120;
const TIER_KEY_MAP: Record<SmartRouteSourceTier, 'primary' | 'secondary' | 'fallback'> = {
  primary: 'primary',
  secondary: 'secondary',
  fallback: 'fallback',
};

export function formatSmartRouteTierLabel(tier: SmartRouteSourceTier): string {
  return i18n.t(`providers:routes.tiers.${TIER_KEY_MAP[tier]}`);
}

export function formatSmartRouteStrategyLabel(strategy: SmartRouteStrategy): string {
  return i18n.t(strategy === 'auto' ? 'providers:routes.strategies.auto' : 'providers:routes.strategies.ordered');
}

export function formatSourceOfflineLabel(availability: SmartRouteSourceAvailability): string {
  if (availability.reason === 'missing') return i18n.t('providers:routes.offline.deleted');
  if (availability.reason === 'disabled') return i18n.t('providers:routes.offline.disabled');
  if (availability.reason === 'no-api-key') return i18n.t('providers:routes.offline.noApiKey');
  return i18n.t('providers:routes.offline.disconnected');
}

export function computeTightestAccountQuotaPercent(account: AntigravityAccountSummary): number | null {
  let min: number | null = null;
  for (const group of account.quotaGroups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.remainingPercent)) continue;
      const clamped = Math.min(100, Math.max(0, bucket.remainingPercent));
      if (min === null || clamped < min) min = clamped;
    }
  }
  return min;
}

export function classifyQuotaTone(remainingPercent: number | null): QuotaTone {
  if (remainingPercent === null || !Number.isFinite(remainingPercent)) return 'neutral';
  if (remainingPercent < 10) return 'danger';
  if (remainingPercent < 30) return 'warn';
  return 'neutral';
}

export function formatAgyAccountPoolStatus(
  status: AntigravityAccountSummary['status'] | 'verification_required' | 'auth_error',
): { readonly label: string; readonly tone: AgyPoolStatusTone } {
  if (status === 'ready') return { label: i18n.t('providers:common.status.ready'), tone: 'ready' };
  if (status === 'cooldown') return { label: i18n.t('providers:common.status.cooldown'), tone: 'cooldown' };
  if (status === 'paused') return { label: i18n.t('providers:common.status.paused'), tone: 'paused' };
  if (status === 'logged-out') return { label: i18n.t('providers:common.status.loggedOut'), tone: 'paused' };
  return { label: i18n.t('providers:common.status.reloginRequired'), tone: 'warning' };
}

export function resolveTopologySourceProviderLabel(
  source: SmartRouteSource,
  catalogModels: readonly CatalogModelEntry[] = [],
  claudeProviders: readonly ClaudeProviderProfile[] = [],
  agyApiProviders: readonly AgyApiProviderProfile[] = [],
): string {
  if (source.providerName?.trim()) return source.providerName.trim();
  const cat = catalogModels.find((m) => m.id === source.modelId && m.engine === source.engine && (!source.providerId || m.providerId === source.providerId));
  if (cat?.providerName?.trim()) return cat.providerName.trim();
  if (source.providerId) {
    const providerName = claudeProviders.find((p) => p.id === source.providerId)?.name.trim()
      ?? agyApiProviders.find((p) => p.id === source.providerId)?.name.trim();
    if (providerName) return providerName;
  }
  return source.engine === 'agy' ? 'Antigravity' : 'Claude Code';
}

export function updateRouteSourceTier(sources: readonly SmartRouteSource[], index: number, tier: SmartRouteSourceTier): SmartRouteSource[] {
  if (!Number.isInteger(index) || index < 0 || index >= sources.length) return [...sources];
  return sources.map((src, i) => (i === index ? { ...src, tier } : src));
}

export function buildSmartRouteUpsertPayload(
  editingId: string | null,
  name: string,
  description: string,
  strategy: SmartRouteStrategy,
  sources: readonly SmartRouteSource[],
): UpsertSmartRouteInput {
  const cleanDesc = description.trim();
  return {
    ...(editingId ? { id: editingId } : {}),
    name: name.trim(),
    ...(cleanDesc ? { description: cleanDesc } : {}),
    strategy,
    sources: sources.map((s) => (strategy === 'auto' ? { ...s, tier: s.tier ?? inferDefaultSmartRouteSourceTier(s) } : { ...s })),
  };
}

function computeColumnHeight(count: number): number {
  return count <= 0 ? 0 : count * NODE_HEIGHT + (count - 1) * NODE_GAP;
}

function buildBezierPath(y1: number, y2: number, width: number): string {
  const cx = width / 2;
  return `M 0 ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${width} ${y2}`;
}

function buildRouteNodes(routes: readonly SmartRouteRecord[], offsetY: number, ctx: ProviderAvailabilityContext): SmartRouteTopologyRouteNode[] {
  return routes.map((route, idx) => {
    const strategy: SmartRouteStrategy = route.strategy === 'auto' ? 'auto' : 'ordered';
    const summary = summarizeRouteAvailability(route.sources, ctx);
    const y = offsetY + idx * (NODE_HEIGHT + NODE_GAP);
    return {
      id: `route:${route.id}`, routeId: route.id, name: route.name, strategy,
      strategyLabel: formatSmartRouteStrategyLabel(strategy), sourceCount: route.sources.length,
      offlineCount: summary.offlineCount, offlineSummary: summary.summaryLabel,
      x: 0, y, centerY: y + NODE_HEIGHT / 2, height: NODE_HEIGHT,
    };
  });
}

function buildSourceNodes(
  routes: readonly SmartRouteRecord[],
  catalogModels: readonly CatalogModelEntry[],
  claudeProviders: readonly ClaudeProviderProfile[],
  agyApiProviders: readonly AgyApiProviderProfile[],
  offsetY: number,
  ctx: ProviderAvailabilityContext,
): SmartRouteTopologySourceNode[] {
  const seen = new Set<string>();
  const nodes: SmartRouteTopologySourceNode[] = [];
  for (const route of routes) {
    for (const src of route.sources) {
      const key = buildSourceKey(src);
      if (seen.has(key)) continue;
      seen.add(key);
      const y = offsetY + nodes.length * (NODE_HEIGHT + NODE_GAP);
      const providerLabel = resolveTopologySourceProviderLabel(src, catalogModels, claudeProviders, agyApiProviders);
      const availability = getSmartRouteSourceAvailability(src, ctx);
      const tier = src.tier ?? inferDefaultSmartRouteSourceTier(src);
      nodes.push({
        id: `source:${key}`, key, engine: src.engine, ...(src.providerId ? { providerId: src.providerId } : {}),
        providerLabel, modelLabel: resolveSourceModelLabel(src, catalogModels), modelId: src.modelId,
        badgeKind: resolveSourceBadgeKind(src, providerLabel), ...(src.effortLevel ? { effortLevel: src.effortLevel } : {}),
        tier, tierLabel: formatSmartRouteTierLabel(tier), available: availability.available,
        offlineLabel: availability.available ? null : formatSourceOfflineLabel(availability),
        isAgyOAuthPool: src.engine === 'agy' && !src.providerId,
        x: GRAPH_SVG_WIDTH, y, centerY: y + NODE_HEIGHT / 2, height: NODE_HEIGHT,
      });
    }
  }
  return nodes;
}

function buildAccountNodes(agyAccounts: readonly AntigravityAccountSummary[], offsetY: number): SmartRouteTopologyAccountNode[] {
  return agyAccounts.map((account, idx) => {
    const y = offsetY + idx * (NODE_HEIGHT + NODE_GAP);
    const statusInfo = formatAgyAccountPoolStatus(account.status);
    const remainingPercent = computeTightestAccountQuotaPercent(account);
    const primaryLabel = account.email?.trim() || account.label?.trim() || account.id;
    const subLabel = account.email && account.label?.trim() && account.label.trim() !== account.email.trim() ? account.label.trim() : null;
    return {
      id: `account:${account.id}`, accountId: account.id, label: primaryLabel, subLabel, status: account.status,
      statusLabel: statusInfo.label, statusTone: statusInfo.tone, remainingPercent,
      quotaTone: classifyQuotaTone(remainingPercent), enabled: !account.paused && account.status !== 'logged-out' && !account.loggedOut, activeLeases: account.activeLeases,
      isDefault: account.isDefault, x: GRAPH_SVG_WIDTH * 2, y, centerY: y + NODE_HEIGHT / 2, height: NODE_HEIGHT,
    };
  });
}

function buildRouteToSourceEdges(
  routes: readonly SmartRouteRecord[],
  routeNodes: readonly SmartRouteTopologyRouteNode[],
  sourceNodes: readonly SmartRouteTopologySourceNode[],
): SmartRouteTopologyRouteEdge[] {
  const routeMap = new Map(routeNodes.map((n) => [n.routeId, n]));
  const sourceMap = new Map(sourceNodes.map((n) => [n.key, n]));
  const edges: SmartRouteTopologyRouteEdge[] = [];
  for (const route of routes) {
    const rNode = routeMap.get(route.id);
    if (!rNode) continue;
    route.sources.forEach((src, idx) => {
      const sourceKey = buildSourceKey(src);
      const sNode = sourceMap.get(sourceKey);
      if (!sNode) return;
      const tier = src.tier ?? inferDefaultSmartRouteSourceTier(src);
      edges.push({
        id: `edge-rs::${route.id}::${idx}::${sourceKey}`, fromId: rNode.id, toId: sNode.id, routeId: route.id,
        sourceKey, order: idx + 1, isPrimary: route.strategy === 'auto' ? tier === 'primary' : idx === 0,
        isOffline: !sNode.available, tier, tierLabel: formatSmartRouteTierLabel(tier),
        pathD: buildBezierPath(rNode.centerY, sNode.centerY, GRAPH_SVG_WIDTH),
      });
    });
  }
  return edges;
}

function buildSourceToAccountEdges(
  sourceNodes: readonly SmartRouteTopologySourceNode[],
  accountNodes: readonly SmartRouteTopologyAccountNode[],
): SmartRouteTopologyAccountEdge[] {
  if (accountNodes.length === 0) return [];
  const edges: SmartRouteTopologyAccountEdge[] = [];
  for (const sNode of sourceNodes) {
    if (!sNode.isAgyOAuthPool) continue;
    for (const aNode of accountNodes) {
      edges.push({
        id: `edge-sa::${sNode.key}::${aNode.accountId}`, fromId: sNode.id, toId: aNode.id,
        sourceKey: sNode.key, accountId: aNode.accountId,
        isOffline: !sNode.available || !aNode.enabled || aNode.statusTone !== 'ready',
        pathD: buildBezierPath(sNode.centerY, aNode.centerY, GRAPH_SVG_WIDTH),
      });
    }
  }
  return edges;
}

export function buildSmartRouteTopologyLayout(
  routes: readonly SmartRouteRecord[],
  catalogModels: readonly CatalogModelEntry[] = [],
  claudeProviders: readonly ClaudeProviderProfile[] = [],
  agyApiProviders: readonly AgyApiProviderProfile[] = [],
  agyAccounts: readonly AntigravityAccountSummary[] = [],
  availabilityCtx?: ProviderAvailabilityContext,
): SmartRouteTopologyLayout {
  const hasAccountsColumn = agyAccounts.length > 0;
  if (routes.length === 0) {
    return { routes: [], sources: [], accounts: [], edgesRouteToSource: [], edgesSourceToAccount: [], hasAccountsColumn, svgWidth: GRAPH_SVG_WIDTH, height: 0 };
  }
  const ctx: ProviderAvailabilityContext = availabilityCtx ?? { claudeProviders, activeClaudeProviderId: claudeProviders[0]?.id ?? null, agyAccounts, agyApiProviders };
  const uniqueSourceCount = new Set(routes.flatMap((r) => r.sources.map((s) => buildSourceKey(s)))).size;
  const routesHeight = computeColumnHeight(routes.length);
  const sourcesHeight = computeColumnHeight(uniqueSourceCount);
  const accountsHeight = computeColumnHeight(agyAccounts.length);
  const contentHeight = Math.max(routesHeight, sourcesHeight, accountsHeight, NODE_HEIGHT);
  const routeNodes = buildRouteNodes(routes, GRAPH_PAD_Y + Math.max(0, (contentHeight - routesHeight) / 2), ctx);
  const sourceNodes = buildSourceNodes(routes, catalogModels, claudeProviders, agyApiProviders, GRAPH_PAD_Y + Math.max(0, (contentHeight - sourcesHeight) / 2), ctx);
  const accountNodes = hasAccountsColumn ? buildAccountNodes(agyAccounts, GRAPH_PAD_Y + Math.max(0, (contentHeight - accountsHeight) / 2)) : [];
  return {
    routes: routeNodes, sources: sourceNodes, accounts: accountNodes,
    edgesRouteToSource: buildRouteToSourceEdges(routes, routeNodes, sourceNodes),
    edgesSourceToAccount: buildSourceToAccountEdges(sourceNodes, accountNodes),
    hasAccountsColumn, svgWidth: GRAPH_SVG_WIDTH, height: contentHeight + GRAPH_PAD_Y * 2,
  };
}

function traverseGraphDirection(
  startId: string,
  adjacency: ReadonlyMap<string, readonly { readonly edgeId: string; readonly nextId: string }[]>,
  nodeIds: Set<string>,
  edgeIds: Set<string>,
): void {
  const queue = [startId];
  const visited = new Set<string>([startId]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const link of adjacency.get(current) ?? []) {
      edgeIds.add(link.edgeId);
      nodeIds.add(link.nextId);
      if (!visited.has(link.nextId)) { visited.add(link.nextId); queue.push(link.nextId); }
    }
  }
}

export function computeConnectedNodeIds(hoveredNodeId: string | null, layout: SmartRouteTopologyLayout): ConnectedTopologyHighlight {
  if (!hoveredNodeId) return { nodeIds: new Set(), edgeIds: new Set() };
  const forward = new Map<string, Array<{ readonly edgeId: string; readonly nextId: string }>>();
  const backward = new Map<string, Array<{ readonly edgeId: string; readonly nextId: string }>>();
  for (const edge of [...layout.edgesRouteToSource, ...layout.edgesSourceToAccount]) {
    const fwd = forward.get(edge.fromId) ?? [];
    fwd.push({ edgeId: edge.id, nextId: edge.toId });
    forward.set(edge.fromId, fwd);
    const bwd = backward.get(edge.toId) ?? [];
    bwd.push({ edgeId: edge.id, nextId: edge.fromId });
    backward.set(edge.toId, bwd);
  }
  const nodeIds = new Set<string>([hoveredNodeId]);
  const edgeIds = new Set<string>();
  traverseGraphDirection(hoveredNodeId, forward, nodeIds, edgeIds);
  traverseGraphDirection(hoveredNodeId, backward, nodeIds, edgeIds);
  return { nodeIds, edgeIds };
}
