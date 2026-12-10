/**
 * Purpose: Pure DOM-free state, preset, reorder, and SVG flow-graph layout helpers for Smart Routes (「智能路由」).
 * Context: Powers SmartRoutesDetailPane, SmartRouteEditor, and phase8-smart-routes-ui unit tests.
 * Exports/Usage: Export SMART_ROUTE_PRESETS, buildSmartRouteGraphLayout, moveRouteSource, addRouteSource, removeRouteSource, and label/validation helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import {
  EFFORT_LEVELS,
  extractSmartRouteId,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type EffortLevel,
  type HarnessId,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
  type SmartRouteRecord,
  type SmartRouteSource,
  type UpsertSmartRouteInput,
  type UpsertPartnerInput,
} from '../../types/index.ts';

export interface SmartRoutePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export const SMART_ROUTE_PRESETS: readonly SmartRoutePreset[] = [
  {
    id: 'partner-model',
    name: '伙伴模型',
    description: '优先使用主力强模型，额度耗尽或不可用时按顺序自动回退到备选来源。',
  },
  {
    id: 'helper-model',
    name: '辅助模型',
    description: '用于轻量总结、快速检索与日常辅助任务的低延迟、高性价比来源路由。',
  },
];

export type SourceBadgeKind = 'agy' | 'cpa' | 'claude';

export interface SmartRouteGraphRouteNode {
  readonly routeId: string;
  readonly name: string;
  readonly sourceCount: number;
  readonly x: number;
  readonly y: number;
  readonly centerY: number;
  readonly height: number;
}

export interface SmartRouteGraphSourceNode {
  readonly key: string;
  readonly engine: HarnessId;
  readonly providerLabel: string;
  readonly modelLabel: string;
  readonly modelId: string;
  readonly badgeKind: SourceBadgeKind;
  readonly effortLevel?: EffortLevel;
  readonly x: number;
  readonly y: number;
  readonly centerY: number;
  readonly height: number;
}

export interface SmartRouteGraphEdge {
  readonly id: string;
  readonly routeId: string;
  readonly sourceKey: string;
  readonly order: number;
  readonly isPrimary: boolean;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly pathD: string;
}

export interface SmartRouteGraphLayout {
  readonly routeNodes: readonly SmartRouteGraphRouteNode[];
  readonly sourceNodes: readonly SmartRouteGraphSourceNode[];
  readonly edges: readonly SmartRouteGraphEdge[];
  readonly width: number;
  readonly height: number;
}

const NODE_HEIGHT = 54;
const NODE_GAP = 10;
const GRAPH_PAD_Y = 8;
const GRAPH_SVG_WIDTH = 120;

export function buildSourceKey(
  source: Pick<SmartRouteSource, 'engine' | 'providerId' | 'modelId'>,
): string {
  return `${source.engine}::${source.providerId ?? ''}::${source.modelId}`;
}

export function moveRouteSource(
  sources: readonly SmartRouteSource[],
  index: number,
  delta: number,
): SmartRouteSource[] {
  if (!Number.isInteger(index) || index < 0 || index >= sources.length) {
    return [...sources];
  }
  const target = index + delta;
  if (!Number.isInteger(target) || target < 0 || target >= sources.length || target === index) {
    return [...sources];
  }
  const next = [...sources];
  const current = next[index];
  next[index] = next[target];
  next[target] = current;
  return next;
}

export function addRouteSource(
  sources: readonly SmartRouteSource[],
  entry: SmartRouteSource,
): SmartRouteSource[] {
  const key = buildSourceKey(entry);
  if (sources.some((item) => buildSourceKey(item) === key)) {
    return [...sources];
  }
  return [...sources, { ...entry }];
}

export function removeRouteSource(
  sources: readonly SmartRouteSource[],
  index: number,
): SmartRouteSource[] {
  if (!Number.isInteger(index) || index < 0 || index >= sources.length) {
    return [...sources];
  }
  return sources.filter((_, i) => i !== index);
}

export function updateRouteSourceEffort(
  sources: readonly SmartRouteSource[],
  index: number,
  effortLevel?: EffortLevel,
): SmartRouteSource[] {
  if (!Number.isInteger(index) || index < 0 || index >= sources.length) {
    return [...sources];
  }
  return sources.map((src, i) => {
    if (i !== index) return src;
    if (!effortLevel) {
      const { effortLevel: _removed, ...rest } = src;
      return rest;
    }
    return { ...src, effortLevel };
  });
}

const DEFAULT_ROUTE_EFFORT_OPTIONS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];

const ROUTE_EFFORT_LABELS: Record<EffortLevel, string> = {
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

export function formatRouteEffortLabel(level: EffortLevel): string {
  return ROUTE_EFFORT_LABELS[level];
}

export function resolveSourceEffortOptions(
  source: SmartRouteSource,
  catalog: readonly CatalogModelEntry[] = [],
): EffortLevel[] {
  const match = findMatchingCatalogEntry(source, catalog);
  const base = match?.effortLevels && match.effortLevels.length > 0 ? match.effortLevels : DEFAULT_ROUTE_EFFORT_OPTIONS;
  const set = new Set<EffortLevel>(base);
  if (source.effortLevel) set.add(source.effortLevel);
  return EFFORT_LEVELS.filter((lvl) => set.has(lvl));
}

export function catalogEntryToRouteSource(entry: CatalogModelEntry): SmartRouteSource {
  return {
    engine: entry.engine,
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    ...(entry.providerName ? { providerName: entry.providerName } : {}),
    modelId: entry.id,
    label: entry.name,
  };
}

function findMatchingCatalogEntry(
  source: SmartRouteSource,
  catalog: readonly CatalogModelEntry[],
): CatalogModelEntry | undefined {
  return catalog.find(
    (item) =>
      item.id === source.modelId &&
      item.engine === source.engine &&
      (!source.providerId || item.providerId === source.providerId),
  );
}

export function resolveSourceProviderLabel(
  source: SmartRouteSource,
  catalog: readonly CatalogModelEntry[] = [],
  providers: readonly ClaudeProviderProfile[] = [],
): string {
  if (source.providerName?.trim()) return source.providerName.trim();
  const catalogMatch = findMatchingCatalogEntry(source, catalog);
  if (catalogMatch?.providerName?.trim()) return catalogMatch.providerName.trim();
  if (source.providerId) {
    const providerMatch = providers.find((p) => p.id === source.providerId);
    if (providerMatch?.name.trim()) return providerMatch.name.trim();
  }
  return source.engine === 'agy' ? 'Antigravity' : 'Claude Code';
}

export function resolveSourceModelLabel(
  source: SmartRouteSource,
  catalog: readonly CatalogModelEntry[] = [],
): string {
  if (source.label?.trim()) return source.label.trim();
  const catalogMatch = findMatchingCatalogEntry(source, catalog);
  if (catalogMatch?.name.trim()) return catalogMatch.name.trim();
  return source.modelId;
}

export function resolveSourceBadgeKind(
  source: SmartRouteSource,
  providerLabel: string,
): SourceBadgeKind {
  if (source.engine === 'agy') return 'agy';
  const hay = `${source.providerId ?? ''} ${providerLabel}`.toLowerCase();
  if (hay.includes('cpa') || hay.includes('proxy') || hay.includes('new-api') || hay.includes('sub2api')) {
    return 'cpa';
  }
  return 'claude';
}

export function filterCatalogForRoutePicker(
  catalog: readonly CatalogModelEntry[],
  query: string,
  engineFilter: 'all' | HarnessId,
  options?: { readonly claudeAvailable?: boolean },
): CatalogModelEntry[] {
  const q = query.trim().toLowerCase();
  const allowClaude = options?.claudeAvailable !== false;
  return catalog.filter((item) => {
    if (item.enabled === false) return false;
    if (!allowClaude && item.engine === 'claude-code') return false;
    if (engineFilter !== 'all' && item.engine !== engineFilter) return false;
    if (!q) return true;
    const provider = (item.providerName ?? (item.engine === 'agy' ? 'Antigravity' : 'Claude Code')).toLowerCase();
    return (
      item.name.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q) ||
      provider.includes(q)
    );
  });
}

export function validateSmartRouteDraft(
  name: string,
  sources: readonly SmartRouteSource[],
): string | null {
  if (!name.trim()) return '请填写路由名称（例如「伙伴模型」）。';
  if (sources.length === 0) return '请至少添加 1 个模型来源。';
  return null;
}

export function buildUpsertSmartRouteInput(
  editingId: string | null,
  name: string,
  description: string,
  sources: readonly SmartRouteSource[],
): UpsertSmartRouteInput {
  const cleanDesc = description.trim();
  return {
    ...(editingId ? { id: editingId } : {}),
    name: name.trim(),
    ...(cleanDesc ? { description: cleanDesc } : {}),
    strategy: 'ordered',
    sources: sources.map((s) => ({ ...s })),
  };
}

function computeColumnHeight(count: number): number {
  if (count <= 0) return 0;
  return count * NODE_HEIGHT + (count - 1) * NODE_GAP;
}

function collectUniqueSourceNodes(
  routes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
  providers: readonly ClaudeProviderProfile[],
  offsetY: number,
): SmartRouteGraphSourceNode[] {
  const seen = new Set<string>();
  const nodes: SmartRouteGraphSourceNode[] = [];
  for (const route of routes) {
    for (const src of route.sources) {
      const key = buildSourceKey(src);
      if (seen.has(key)) continue;
      seen.add(key);
      const y = offsetY + nodes.length * (NODE_HEIGHT + NODE_GAP);
      const providerLabel = resolveSourceProviderLabel(src, catalog, providers);
      nodes.push({
        key,
        engine: src.engine,
        providerLabel,
        modelLabel: resolveSourceModelLabel(src, catalog),
        modelId: src.modelId,
        badgeKind: resolveSourceBadgeKind(src, providerLabel),
        ...(src.effortLevel ? { effortLevel: src.effortLevel } : {}),
        x: GRAPH_SVG_WIDTH,
        y,
        centerY: y + NODE_HEIGHT / 2,
        height: NODE_HEIGHT,
      });
    }
  }
  return nodes;
}

function buildGraphEdges(
  routes: readonly SmartRouteRecord[],
  routeNodes: readonly SmartRouteGraphRouteNode[],
  sourceNodes: readonly SmartRouteGraphSourceNode[],
): SmartRouteGraphEdge[] {
  const routeMap = new Map(routeNodes.map((n) => [n.routeId, n]));
  const sourceMap = new Map(sourceNodes.map((n) => [n.key, n]));
  const edges: SmartRouteGraphEdge[] = [];
  const cx = GRAPH_SVG_WIDTH / 2;

  for (const route of routes) {
    const rNode = routeMap.get(route.id);
    if (!rNode) continue;
    route.sources.forEach((src, idx) => {
      const sourceKey = buildSourceKey(src);
      const sNode = sourceMap.get(sourceKey);
      if (!sNode) return;
      const y1 = rNode.centerY;
      const y2 = sNode.centerY;
      edges.push({
        id: `${route.id}::${idx}::${sourceKey}`,
        routeId: route.id,
        sourceKey,
        order: idx + 1,
        isPrimary: idx === 0,
        x1: 0,
        y1,
        x2: GRAPH_SVG_WIDTH,
        y2,
        pathD: `M 0 ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${GRAPH_SVG_WIDTH} ${y2}`,
      });
    });
  }
  return edges;
}

export function buildSmartRouteGraphLayout(
  routes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[] = [],
  providers: readonly ClaudeProviderProfile[] = [],
): SmartRouteGraphLayout {
  if (routes.length === 0) {
    return { routeNodes: [], sourceNodes: [], edges: [], width: GRAPH_SVG_WIDTH, height: 0 };
  }
  const uniqueSourceCount = new Set(
    routes.flatMap((r) => r.sources.map((s) => buildSourceKey(s))),
  ).size;
  const routesHeight = computeColumnHeight(routes.length);
  const sourcesHeight = computeColumnHeight(uniqueSourceCount);
  const contentHeight = Math.max(routesHeight, sourcesHeight, NODE_HEIGHT);
  const routeOffsetY = GRAPH_PAD_Y + Math.max(0, (contentHeight - routesHeight) / 2);
  const sourceOffsetY = GRAPH_PAD_Y + Math.max(0, (contentHeight - sourcesHeight) / 2);

  const routeNodes: SmartRouteGraphRouteNode[] = routes.map((route, idx) => {
    const y = routeOffsetY + idx * (NODE_HEIGHT + NODE_GAP);
    return {
      routeId: route.id,
      name: route.name,
      sourceCount: route.sources.length,
      x: 0,
      y,
      centerY: y + NODE_HEIGHT / 2,
      height: NODE_HEIGHT,
    };
  });
  const sourceNodes = collectUniqueSourceNodes(routes, catalog, providers, sourceOffsetY);
  const edges = buildGraphEdges(routes, routeNodes, sourceNodes);

  return {
    routeNodes,
    sourceNodes,
    edges,
    width: GRAPH_SVG_WIDTH,
    height: contentHeight + GRAPH_PAD_Y * 2,
  };
}

export interface PartnerEffectiveModelDisplay {
  readonly mode: 'route' | 'model' | 'inherit';
  readonly modelId: string | null;
  readonly label: string;
  readonly inheritedLabel: string | null;
  readonly isInherited: boolean;
  readonly hint: string;
}

function resolveModelOrRouteLabel(
  rawModelId: string | null | undefined,
  smartRoutes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
): { readonly mode: 'route' | 'model'; readonly label: string; readonly sourceCount?: number } | null {
  const clean = (rawModelId ?? '').trim();
  if (!clean) return null;
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const route = smartRoutes.find((r) => r.id === routeId);
    return { mode: 'route', label: route?.name.trim() || routeId, sourceCount: route?.sources.length };
  }
  const matched = catalog.find((m) => m.id === clean);
  return { mode: 'model', label: matched?.name.trim() || clean };
}

export function resolveEffectivePartnerModelDisplay(
  partner: Pick<RegisteredPartnerRecord, 'defaultModel' | 'model'>,
  defaultStartupModel: string | null | undefined,
  smartRoutes: readonly SmartRouteRecord[] = [],
  catalog: readonly CatalogModelEntry[] = [],
): PartnerEffectiveModelDisplay {
  const rawExplicit = partner.defaultModel !== undefined ? partner.defaultModel : partner.model;
  const explicit = resolveModelOrRouteLabel(rawExplicit, smartRoutes, catalog);
  if (explicit) {
    if (explicit.mode === 'route') {
      const hint =
        explicit.sourceCount !== undefined
          ? `使用智能路由「${explicit.label}」（${explicit.sourceCount} 个来源）`
          : `使用智能路由「${explicit.label}」`;
      return { mode: 'route', modelId: rawExplicit!.trim(), label: `✨ ${explicit.label}`, inheritedLabel: null, isInherited: false, hint };
    }
    return { mode: 'model', modelId: rawExplicit!.trim(), label: explicit.label, inheritedLabel: null, isInherited: false, hint: `专属模型 · ${explicit.label}` };
  }
  const startup = resolveModelOrRouteLabel(defaultStartupModel, smartRoutes, catalog);
  const inheritedLabel = startup ? (startup.mode === 'route' ? `✨ ${startup.label}` : startup.label) : null;
  return {
    mode: 'inherit',
    modelId: null,
    label: inheritedLabel ? `跟随默认启动模型（${inheritedLabel}）` : '跟随默认启动模型',
    inheritedLabel,
    isInherited: true,
    hint: inheritedLabel ? `当前跟随默认启动模型：${inheritedLabel}` : '未单独指定，跟随系统默认启动模型。',
  };
}

export function buildPartnerModelUpdateInput(
  detail: PartnerDetailRecord,
  patch: {
    readonly engine: HarnessId;
    readonly modelId: string | null;
    readonly effortLevel: EffortLevel;
    readonly ultracode: boolean;
  },
): UpsertPartnerInput {
  const m = detail.manifest;
  const cleanModel = patch.modelId?.trim() || null;
  return {
    id: detail.id,
    name: m.name,
    description: m.description,
    defaultHarness: patch.engine,
    modelTier: m.modelTier,
    ...(cleanModel ? { harnessModels: { [patch.engine]: cleanModel } } : {}),
    nativeTools: [...m.nativeTools],
    soulMarkdown: detail.soulMarkdown,
    mcpConfig: { servers: { ...detail.mcpConfig.servers } },
    skills: [...m.skills],
    ...(m.tags ? { tags: [...m.tags] } : {}),
    ...(m.mainAgent !== undefined ? { mainAgent: m.mainAgent } : {}),
    ...(m.subagent !== undefined ? { subagent: m.subagent } : {}),
    defaultModel: cleanModel,
    defaultEffort: patch.effortLevel,
    ultracode: patch.engine === 'claude-code' ? patch.ultracode : false,
    ...(m.fallbackModels ? { fallbackModels: [...m.fallbackModels] } : {}),
    ...(m.defaultPermissionMode ? { defaultPermissionMode: m.defaultPermissionMode } : {}),
    ...(m.skillGrants ? { skillGrants: m.skillGrants } : {}),
    ...(m.delegatesTo ? { delegatesTo: [...m.delegatesTo] } : {}),
  };
}
