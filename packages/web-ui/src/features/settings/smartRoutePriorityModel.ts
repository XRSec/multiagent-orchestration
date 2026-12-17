/**
 * Purpose: Pure DOM-free priority preset ('speed' | 'balanced' | 'quality') and source weight (1..100) helpers for Smart Routes UI.
 * Context: Keeps smartRoutesModel.ts untouched under 500L while powering SmartRouteStrategyControls, SmartRoutesDetailPane, and SmartRouteDryRunPanel.
 * Exports/Usage: Export SMART_ROUTE_PRIORITY_PRESET_OPTIONS, formatSmartRoutePriorityLabel, describeSmartRoutePriorityPreset, clampSmartRouteWeight, formatSmartRouteWeightBadge, and payload helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  SmartRoutePriorityPreset,
  SmartRouteRecord,
  SmartRouteSource,
  UpsertSmartRouteInput,
} from '../../types/index.ts';

export interface SmartRoutePriorityPresetOption {
  readonly value: SmartRoutePriorityPreset;
  readonly label: string;
  readonly description: string;
}

export const DEFAULT_SMART_ROUTE_WEIGHT = 50;

export const SMART_ROUTE_PRIORITY_PRESET_OPTIONS: readonly SmartRoutePriorityPresetOption[] = [
  {
    value: 'speed',
    get label() { return i18n.t('providers:routes.priorityPresets.speedLabel'); },
    get description() { return i18n.t('providers:routes.priorityPresets.speedDesc'); },
  },
  {
    value: 'balanced',
    get label() { return i18n.t('providers:routes.priorityPresets.balancedLabel'); },
    get description() { return i18n.t('providers:routes.priorityPresets.balancedDesc'); },
  },
  {
    value: 'quality',
    get label() { return i18n.t('providers:routes.priorityPresets.qualityLabel'); },
    get description() { return i18n.t('providers:routes.priorityPresets.qualityDesc'); },
  },
];

const PRESET_OPTION_MAP: Readonly<Record<SmartRoutePriorityPreset, SmartRoutePriorityPresetOption>> = {
  speed: SMART_ROUTE_PRIORITY_PRESET_OPTIONS[0]!,
  balanced: SMART_ROUTE_PRIORITY_PRESET_OPTIONS[1]!,
  quality: SMART_ROUTE_PRIORITY_PRESET_OPTIONS[2]!,
};

export function normalizeSmartRoutePriorityPreset(
  preset?: SmartRoutePriorityPreset | null,
): SmartRoutePriorityPreset {
  if (preset === 'speed' || preset === 'balanced' || preset === 'quality') return preset;
  return 'balanced';
}

export function formatSmartRoutePriorityLabel(preset?: SmartRoutePriorityPreset | null): string {
  return PRESET_OPTION_MAP[normalizeSmartRoutePriorityPreset(preset)].label;
}

export function describeSmartRoutePriorityPreset(preset?: SmartRoutePriorityPreset | null): string {
  return PRESET_OPTION_MAP[normalizeSmartRoutePriorityPreset(preset)].description;
}

export function clampSmartRouteWeight(weight?: number | null): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return DEFAULT_SMART_ROUTE_WEIGHT;
  return Math.min(100, Math.max(1, Math.round(weight)));
}

export function formatSmartRouteWeightBadge(weight?: number | null): string {
  return i18n.t('providers:routes.priorityPresets.weightBadge', { weight: clampSmartRouteWeight(weight) });
}

export function updateRouteSourceWeight(
  sources: readonly SmartRouteSource[],
  index: number,
  weight?: number | null,
): SmartRouteSource[] {
  if (!Number.isInteger(index) || index < 0 || index >= sources.length) return [...sources];
  const normalized = clampSmartRouteWeight(weight);
  return sources.map((src, idx) => (idx === index ? { ...src, weight: normalized } : src));
}

export function buildSmartRoutePriorityUpsertPayload(
  route: SmartRouteRecord,
  patch: {
    readonly priorityPreset?: SmartRoutePriorityPreset;
    readonly sources?: readonly SmartRouteSource[];
  } = {},
): UpsertSmartRouteInput {
  const strategy = route.strategy === 'auto' ? 'auto' : 'ordered';
  const nextPreset = patch.priorityPreset ?? route.priorityPreset;
  const cleanDesc = route.description?.trim();
  const nextSources = (patch.sources ?? route.sources).map((src) => ({
    ...src,
    ...(typeof src.weight === 'number' && Number.isFinite(src.weight)
      ? { weight: clampSmartRouteWeight(src.weight) }
      : {}),
  }));
  return {
    id: route.id,
    name: route.name.trim(),
    ...(cleanDesc ? { description: cleanDesc } : {}),
    strategy,
    ...(strategy === 'auto' || nextPreset !== undefined
      ? { priorityPreset: normalizeSmartRoutePriorityPreset(nextPreset) }
      : {}),
    sources: nextSources,
  };
}
