/**
 * Purpose: Pure DOM-free state, preset, reorder, and validation helpers for Smart Routes.
 * Context: Powers SmartRoutesDetailPane, SmartRouteEditor, and phase8-smart-routes-ui unit tests; re-exports graph/partner helpers from smartRoutesModelHelpers.ts.
 * Exports/Usage: Export SMART_ROUTE_PRESETS, buildSmartRouteGraphLayout, moveRouteSource, addRouteSource, removeRouteSource, and label/validation helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../i18n/index.ts, ../../types/index.ts, ./smartRoutesModelHelpers.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  EFFORT_LEVELS,
  type CatalogModelEntry,
  type EffortLevel,
  type HarnessId,
  type SmartRouteSource,
  type UpsertSmartRouteInput,
} from '../../types/index.ts';
import { buildSourceKey, findMatchingCatalogEntry } from './smartRoutesModelHelpers.ts';

export {
  buildPartnerModelUpdateInput,
  buildSmartRouteGraphLayout,
  buildSourceKey,
  resolveEffectivePartnerModelDisplay,
  resolveSourceBadgeKind,
  resolveSourceModelLabel,
  resolveSourceProviderLabel,
  type PartnerEffectiveModelDisplay,
  type SmartRouteGraphEdge,
  type SmartRouteGraphLayout,
  type SmartRouteGraphRouteNode,
  type SmartRouteGraphSourceNode,
  type SourceBadgeKind,
} from './smartRoutesModelHelpers.ts';

export interface SmartRoutePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export const SMART_ROUTE_PRESETS: readonly SmartRoutePreset[] = [
  {
    id: 'partner-model',
    get name() { return i18n.t('providers:routes.presets.partnerName'); },
    get description() { return i18n.t('providers:routes.presets.partnerDesc'); },
  },
  {
    id: 'helper-model',
    get name() { return i18n.t('providers:routes.presets.helperName'); },
    get description() { return i18n.t('providers:routes.presets.helperDesc'); },
  },
];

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

export function formatRouteEffortLabel(level: EffortLevel): string {
  return i18n.t(`providers:routes.effort.${level}`);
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
  if (!name.trim()) return i18n.t('providers:routes.validation.nameRequired');
  if (sources.length === 0) return i18n.t('providers:routes.validation.sourceRequired');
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
