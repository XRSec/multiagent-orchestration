/**
 * Purpose: Pure DOM-free selectors, sorting, effort snapping, and Ultracode state logic for UnifiedModelSelector.
 * Context: Guarantees direct models precede Orchestrator (Carbon/Neon/Argon) models and computes dynamic EffortSlider stops.
 * Exports/Usage: Import sortCatalogModels, resolveEffectiveCatalog, resolveEffectiveEffort, and formatting helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import {
  EFFORT_LEVELS,
  SMART_ROUTE_PREFIX,
  extractSmartRouteId,
  isSmartRouteModelId,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type EffortLevel,
  type EngineQuotaGroup,
  type EnginesStatusSnapshot,
  type HarnessId,
  type ModelsCatalogSnapshot,
  type PermissionMode,
  type SmartRouteRecord,
} from '../../types/index.ts';
import {
  FALLBACK_CATALOG_MODELS,
  isModelEntryCompatibleWithEngine,
} from './modelSelectorCompatibility.ts';

export { FALLBACK_CATALOG_MODELS, isModelEntryCompatibleWithEngine };

export const EFFORT_META: Record<
  EffortLevel,
  { readonly short: string; readonly compactZh: string; readonly full: string }
> = {
  minimal: { short: 'Min', compactZh: '极低', full: 'Minimal · 极速' },
  low: { short: 'Low', compactZh: '低', full: 'Low · 轻量' },
  medium: { short: 'Med', compactZh: '中', full: 'Medium · 均衡' },
  high: { short: 'High', compactZh: '高', full: 'High · 深度' },
  xhigh: { short: 'Extra', compactZh: '极高', full: 'Extra · 超强' },
  max: { short: 'Max', compactZh: '最大', full: 'Max · 满血' },
};

export const MODEL_RAIL_ITEMS = ['recent', 'favorites', 'routes', 'all', 'agy', 'claude-code'] as const;
export type ModelRailFilter = (typeof MODEL_RAIL_ITEMS)[number];

export const MODEL_RAIL_META: Record<ModelRailFilter, { readonly title: string; readonly tooltip: string }> = {
  recent: { title: '最近使用', tooltip: '最近使用' },
  favorites: { title: '已收藏', tooltip: '已收藏' },
  routes: { title: '智能路由', tooltip: '智能路由' },
  all: { title: '全部模型', tooltip: '全部模型' },
  agy: { title: 'Antigravity', tooltip: 'Antigravity' },
  'claude-code': { title: 'Claude Code', tooltip: 'Claude Code' },
};

export const PERMISSION_MODE_META: Record<
  PermissionMode,
  { readonly short: string; readonly label: string; readonly hint: string; readonly requiresConfirm?: boolean }
> = {
  default: { short: '默认权限', label: '默认权限', hint: '操作按需由你审批。' },
  'accept-edits': { short: '允许编辑', label: '允许编辑', hint: '文件编辑直接允许，其他操作按需由你审批。' },
  auto: { short: '自动审批', label: '自动审批', hint: '操作由 AI 模型审批，可能需要额外等待；必要时由你确认。' },
  bypass: { short: '完全访问', label: '完全访问', hint: '常规操作直接允许，可访问工作区外文件和联网执行命令。', requiresConfirm: true },
};

export function resolvePermissionModeSelection(
  currentMode: PermissionMode,
  nextMode: PermissionMode,
): { readonly appliedMode: PermissionMode | null; readonly needsFullAccessConfirm: boolean } {
  if (nextMode === 'bypass' && currentMode !== 'bypass') {
    return { appliedMode: null, needsFullAccessConfirm: true };
  }
  return { appliedMode: nextMode, needsFullAccessConfirm: false };
}

export function buildModelSelectionPatch(
  entry: CatalogModelEntry,
  currentEffort: EffortLevel | null | undefined,
  ultracode: boolean,
): {
  readonly engine: HarnessId;
  readonly modelId: string;
  readonly effortLevel: EffortLevel;
  readonly ultracode: boolean;
} {
  return {
    engine: entry.engine,
    modelId: entry.id,
    effortLevel: resolveEffectiveEffort(currentEffort, entry),
    ultracode: entry.engine === 'claude-code' ? ultracode : false,
  };
}

function formatSmartRouteDescription(route: SmartRouteRecord): string {
  const first = route.sources[0];
  if (!first) return '0 个来源 · 未配置';
  const preview = first.label?.trim() || first.modelId;
  return `${route.sources.length} 个来源 · 按顺序用 · ${preview}`;
}

export function buildSmartRouteCatalogEntries(
  routes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[] = [],
): CatalogModelEntry[] {
  return routes.map((route) => {
    const first = route.sources[0];
    const match = first
      ? catalog.find((c) => c.id === first.modelId && c.engine === first.engine && (!first.providerId || c.providerId === first.providerId))
      : undefined;
    const baseStops = match?.effortLevels && match.effortLevels.length > 0 ? match.effortLevels : (['low', 'medium', 'high', 'max'] as const);
    const effortLevels = normalizeEffortStops(first?.effortLevel ? [...baseStops, first.effortLevel] : baseStops);
    return {
      id: `${SMART_ROUTE_PREFIX}${route.id}`,
      name: route.name,
      engine: first?.engine ?? 'agy',
      providerName: '智能路由',
      providerKind: 'smart-route',
      group: '智能路由',
      description: formatSmartRouteDescription(route),
      isOrchestrator: false,
      effortLevels,
      defaultEffort: first?.effortLevel ?? match?.defaultEffort ?? 'high',
      supportsUltracode: first?.engine === 'claude-code',
      available: route.sources.length > 0,
    };
  });
}

export function resolveEffectiveCatalog(
  modelsCatalog: ModelsCatalogSnapshot | readonly CatalogModelEntry[] | null | undefined,
  options?: { readonly includeDisabled?: boolean },
): readonly CatalogModelEntry[] {
  let list: readonly CatalogModelEntry[];
  if (!modelsCatalog) {
    list = FALLBACK_CATALOG_MODELS;
  } else if (Array.isArray(modelsCatalog)) {
    list = modelsCatalog.length > 0 ? modelsCatalog : FALLBACK_CATALOG_MODELS;
  } else {
    const snapshot = modelsCatalog as Partial<ModelsCatalogSnapshot>;
    list = Array.isArray(snapshot.models) ? snapshot.models : FALLBACK_CATALOG_MODELS;
  }
  if (options?.includeDisabled || !list.some((m) => m.enabled === false)) return list;
  return list.filter((m) => m.enabled !== false);
}

/** Sorts direct models strictly before Orchestrator (Carbon/Neon/Argon) models, keeping available models first within each tier. */
export function sortCatalogModels(
  models: readonly CatalogModelEntry[],
  engineFilter: HarnessId | 'all' = 'all',
): CatalogModelEntry[] {
  const filtered =
    engineFilter === 'all'
      ? [...models]
      : models.filter((m) => isModelEntryCompatibleWithEngine(m, engineFilter));
  return filtered.sort((a, b) =>
    a.isOrchestrator !== b.isOrchestrator
      ? (a.isOrchestrator ? 1 : -1)
      : (a.available !== b.available ? (a.available ? -1 : 1) : 0),
  );
}

export function partitionDirectVsOrchestrator(models: readonly CatalogModelEntry[]): {
  direct: CatalogModelEntry[];
  orchestrators: CatalogModelEntry[];
} {
  const sorted = sortCatalogModels(models, 'all');
  return { direct: sorted.filter((m) => !m.isOrchestrator), orchestrators: sorted.filter((m) => m.isOrchestrator) };
}

export function formatEffortShortLabel(level?: EffortLevel | null): string {
  if (!level || !(level in EFFORT_META)) return 'High';
  return EFFORT_META[level].short;
}

export function resolveEffectiveEffort(
  selectedEffort: EffortLevel | null | undefined,
  model: CatalogModelEntry | undefined,
): EffortLevel {
  const stops = model?.effortLevels && model.effortLevels.length > 0 ? model.effortLevels : (['low', 'medium', 'high'] as const);
  if (selectedEffort && stops.includes(selectedEffort)) return selectedEffort;
  if (model?.defaultEffort && stops.includes(model.defaultEffort)) return model.defaultEffort;
  if (stops.includes('high')) return 'high';
  return stops[stops.length - 1] ?? 'high';
}

export function normalizeEffortStops(levels: readonly EffortLevel[] | undefined): EffortLevel[] {
  if (!levels || levels.length === 0) return ['low', 'medium', 'high'];
  const validSet = new Set(levels);
  const ordered = EFFORT_LEVELS.filter((lvl) => validSet.has(lvl));
  return ordered.length > 0 ? ordered : ['low', 'medium', 'high'];
}

export interface ModelRowTrailingTuple {
  readonly engineBadge: 'Antigravity' | 'Claude';
  readonly effortBadge: string;
  readonly statusLabel: '可用' | '离线';
  readonly available: boolean;
}

export function resolveModelRowTrailingTuple(
  entry: CatalogModelEntry,
  currentEffort?: EffortLevel | null,
  isSelected = false,
): ModelRowTrailingTuple {
  const effectiveEffort = isSelected
    ? resolveEffectiveEffort(currentEffort, entry)
    : (entry.defaultEffort ?? entry.effortLevels[entry.effortLevels.length - 1] ?? 'high');
  return {
    engineBadge: entry.engine === 'claude-code' ? 'Claude' : 'Antigravity',
    effortBadge: formatEffortShortLabel(effectiveEffort),
    statusLabel: entry.available ? '可用' : '离线',
    available: entry.available,
  };
}

export interface UltracodeControlState {
  readonly showToggle: boolean;
  readonly activeBadge: boolean;
  readonly tooltip: string;
}

export function isDefaultInheritModelId(modelId?: string | null): boolean {
  return !modelId || modelId.trim().length === 0;
}

export interface SelectorTriggerSummary {
  readonly isInherit: boolean;
  readonly effectiveEngine: HarnessId;
  readonly displayName: string;
  readonly activeModel: CatalogModelEntry | undefined;
}

export function resolveSelectorTriggerSummary(
  engine: HarnessId,
  modelId: string | null | undefined,
  sortedModels: readonly CatalogModelEntry[],
  inheritTriggerLabel = '自动默认',
  smartRoutes: readonly SmartRouteRecord[] = [],
): SelectorTriggerSummary {
  if (isDefaultInheritModelId(modelId)) {
    const engineRef = sortedModels.find((m) => m.engine === engine && !isSmartRouteModelId(m.id)) ?? sortedModels.find((m) => m.engine === engine);
    return { isInherit: true, effectiveEngine: engine, displayName: inheritTriggerLabel, activeModel: engineRef };
  }
  const cleanId = modelId!.trim();
  const routeId = extractSmartRouteId(cleanId);
  if (routeId) {
    const route = smartRoutes.find((r) => r.id === routeId);
    const routeEntry = route ? buildSmartRouteCatalogEntries([route], sortedModels)[0] : sortedModels.find((m) => m.id === cleanId);
    return {
      isInherit: false,
      effectiveEngine: routeEntry?.engine ?? engine,
      displayName: routeEntry?.name ?? routeId,
      activeModel: routeEntry,
    };
  }
  const matched = sortedModels.find((m) => m.id === cleanId && m.engine === engine) ?? sortedModels.find((m) => m.id === cleanId);
  return {
    isInherit: false,
    effectiveEngine: matched?.engine ?? engine,
    displayName: matched?.name ?? cleanId,
    activeModel: matched ?? sortedModels.find((m) => m.engine === engine),
  };
}

export function resolveUltracodeControlState(
  engine: HarnessId,
  ultracodeEnabled: boolean | undefined,
): UltracodeControlState {
  const isClaude = engine === 'claude-code';
  return {
    showToggle: isClaude,
    activeBadge: isClaude && Boolean(ultracodeEnabled),
    tooltip: '多智能体动态工作流编排（会话级）',
  };
}

export function filterCatalogModels(
  models: readonly CatalogModelEntry[],
  query: string,
): CatalogModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...models];
  return models.filter((m) => {
    const engineLabel = m.engine === 'claude-code' ? 'claude' : 'antigravity';
    return (
      m.id.toLowerCase().includes(q) ||
      m.name.toLowerCase().includes(q) ||
      m.engine.toLowerCase().includes(q) ||
      engineLabel.includes(q) ||
      (m.providerName ? m.providerName.toLowerCase().includes(q) : false) ||
      (m.description ? m.description.toLowerCase().includes(q) : false)
    );
  });
}

function matchesSmartRouteQuery(route: SmartRouteRecord, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (
    route.id.toLowerCase().includes(q) ||
    route.name.toLowerCase().includes(q) ||
    (route.description ? route.description.toLowerCase().includes(q) : false) ||
    '智能路由'.includes(q)
  ) {
    return true;
  }
  return route.sources.some((src) => {
    const engineLabel = src.engine === 'claude-code' ? 'claude' : 'antigravity';
    return (
      src.modelId.toLowerCase().includes(q) ||
      src.engine.toLowerCase().includes(q) ||
      engineLabel.includes(q) ||
      (src.label ? src.label.toLowerCase().includes(q) : false) ||
      (src.providerName ? src.providerName.toLowerCase().includes(q) : false)
    );
  });
}

export function toggleFavoriteId(favorites: readonly string[], modelId: string): string[] {
  const clean = modelId.trim();
  if (!clean) return [...favorites];
  return favorites.includes(clean)
    ? favorites.filter((id) => id !== clean)
    : [...favorites, clean];
}

export function pushRecentModelId(
  recents: readonly string[],
  modelId: string,
  limit = 6,
): string[] {
  const clean = modelId.trim();
  if (!clean) return [...recents].slice(0, limit);
  return [clean, ...recents.filter((id) => id !== clean)].slice(0, limit);
}

function matchCatalogByKey(models: readonly CatalogModelEntry[], key: string): CatalogModelEntry | undefined {
  const clean = key.trim();
  if (!clean) return undefined;
  return models.find((m) => m.id === clean || `${m.engine}:${m.id}` === clean);
}

export interface QuickAccessModelsResult {
  readonly favorites: CatalogModelEntry[];
  readonly recents: CatalogModelEntry[];
  readonly combined: CatalogModelEntry[];
}

function resolveOrderedModelsByKeys(
  models: readonly CatalogModelEntry[],
  keys: readonly string[],
  seen = new Set<string>(),
): CatalogModelEntry[] {
  const result: CatalogModelEntry[] = [];
  for (const key of keys) {
    const entry = matchCatalogByKey(models, key);
    if (entry && !seen.has(`${entry.engine}:${entry.id}`)) {
      seen.add(`${entry.engine}:${entry.id}`);
      result.push(entry);
    }
  }
  return result;
}

export function resolveQuickAccessModels(
  models: readonly CatalogModelEntry[],
  favoriteIds: readonly string[],
  recentIds: readonly string[],
): QuickAccessModelsResult {
  const seen = new Set<string>();
  const favorites = resolveOrderedModelsByKeys(models, favoriteIds, seen);
  const recents = resolveOrderedModelsByKeys(models, recentIds, seen);
  return { favorites, recents, combined: [...favorites, ...recents] };
}

export function formatEffortCompactLabel(level?: EffortLevel | null): string {
  if (!level || !(level in EFFORT_META)) return '高';
  return EFFORT_META[level].compactZh;
}

export function filterModelsByRail(
  models: readonly CatalogModelEntry[],
  rail: ModelRailFilter,
  favoriteIds: readonly string[],
  recentIds: readonly string[],
  smartRoutes: readonly SmartRouteRecord[] = [],
): CatalogModelEntry[] {
  const routeEntries = buildSmartRouteCatalogEntries(smartRoutes, models);
  const routeIds = new Set(routeEntries.map((r) => r.id));
  const concreteModels = models.filter((m) => !isSmartRouteModelId(m.id));
  const combined = [...routeEntries, ...models.filter((m) => !routeIds.has(m.id))];
  if (rail === 'routes') {
    return [...routeEntries, ...models.filter((m) => isSmartRouteModelId(m.id) && !routeIds.has(m.id))];
  }
  if (rail === 'all') return combined;
  if (rail === 'agy' || rail === 'claude-code') {
    return concreteModels.filter((m) => isModelEntryCompatibleWithEngine(m, rail));
  }
  if (rail === 'favorites') return resolveOrderedModelsByKeys(combined, favoriteIds);
  return resolveOrderedModelsByKeys(combined, recentIds);
}

export function resolveRailModelList(params: {
  readonly models: readonly CatalogModelEntry[];
  readonly rail: ModelRailFilter;
  readonly query: string;
  readonly favoriteIds: readonly string[];
  readonly recentIds: readonly string[];
  readonly smartRoutes?: readonly SmartRouteRecord[];
}): {
  readonly effectiveRail: ModelRailFilter;
  readonly items: CatalogModelEntry[];
  readonly isSearching: boolean;
} {
  const smartRoutes = params.smartRoutes ?? [];
  const isSearching = params.query.trim().length > 0;
  if (isSearching) {
    const matchedRoutes = buildSmartRouteCatalogEntries(
      smartRoutes.filter((r) => matchesSmartRouteQuery(r, params.query)),
      params.models,
    );
    const routeIds = new Set(matchedRoutes.map((r) => r.id));
    const matchedModels = filterCatalogModels(params.models, params.query).filter((m) => !routeIds.has(m.id));
    return { effectiveRail: 'all', items: [...matchedRoutes, ...matchedModels], isSearching: true };
  }
  return {
    effectiveRail: params.rail,
    items: filterModelsByRail(params.models, params.rail, params.favoriteIds, params.recentIds, smartRoutes),
    isSearching: false,
  };
}

export function resolveActiveCustomProviderName(
  claudeProviders: readonly ClaudeProviderProfile[] | null | undefined,
  activeClaudeProviderId: string | null | undefined,
  models?: readonly CatalogModelEntry[],
): string | null {
  const active = claudeProviders?.find((p) => p.id === activeClaudeProviderId) ?? null;
  if (active && active.providerKind !== 'anthropic-official') {
    const name = active.name.trim();
    if (name.length > 0) return name;
  }
  const customModel = models?.find(
    (m) =>
      m.engine === 'claude-code' &&
      !isSmartRouteModelId(m.id) &&
      m.providerKind &&
      m.providerKind !== 'anthropic-official' &&
      m.providerKind !== 'smart-route' &&
      m.providerName,
  );
  return customModel?.providerName?.trim() || null;
}

export function resolveRailHeaderTitle(
  rail: ModelRailFilter,
  isSearching: boolean,
  claudeProviderName?: string | null,
): string {
  if (isSearching) return '搜索结果';
  if (rail === 'claude-code' && claudeProviderName && claudeProviderName.trim().length > 0) {
    return claudeProviderName.trim();
  }
  return MODEL_RAIL_META[rail].title;
}

function formatQuotaGroupsSummary(groups: readonly EngineQuotaGroup[]): string | null {
  if (groups.length === 0) return null;
  if (groups.length === 1) {
    const [single] = groups;
    if (!single || single.buckets.length === 0) return null;
    return single.buckets
      .slice(0, 3)
      .map((b) => `${b.label || single.groupName} ${Math.round(b.remainingPercent)}%`)
      .join(' · ');
  }
  const parts = groups
    .map((g) => {
      if (g.buckets.length === 0) return null;
      const minPct = Math.min(...g.buckets.map((b) => b.remainingPercent));
      return `${g.groupName} ${Math.round(minPct)}%`;
    })
    .filter((v): v is string => v !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatEngineQuotaSummary(
  enginesStatus: EnginesStatusSnapshot | null | undefined,
  rail: ModelRailFilter,
): string | null {
  if (!enginesStatus) return null;
  if (rail === 'agy') {
    return formatQuotaGroupsSummary(enginesStatus.agy.quotaGroups);
  }
  if (rail === 'claude-code') {
    const quota = formatQuotaGroupsSummary(enginesStatus.claude.quotaGroups);
    if (quota) return quota;
    return enginesStatus.claude.subscriptionTier?.trim() || null;
  }
  return null;
}
