/**
 * Purpose: Dynamic getter-backed effort, rail, and permission-mode metadata dictionaries for model-selector.
 * Context: Keeps modelSelectorModel.ts <= 500 lines and evaluates i18n.t() dynamically per access for live locale switching.
 * Exports/Usage: Export MODEL_RAIL_ITEMS, ModelRailFilter, EFFORT_META, MODEL_RAIL_META, and PERMISSION_MODE_META.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../i18n/index.ts, ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { EffortLevel, PermissionMode } from '../../types/index.ts';

export const MODEL_RAIL_ITEMS = ['recent', 'favorites', 'routes', 'all', 'agy', 'claude-code'] as const;
export type ModelRailFilter = (typeof MODEL_RAIL_ITEMS)[number];

function createEffortMetaEntry(level: EffortLevel): {
  readonly short: string;
  readonly compactZh: string;
  readonly full: string;
} {
  return {
    get short() { return i18n.t(`composer:effort.levels.${level}.short`); },
    get compactZh() { return i18n.t(`composer:effort.levels.${level}.compact`); },
    get full() { return i18n.t(`composer:effort.levels.${level}.full`); },
  };
}

export const EFFORT_META: Record<
  EffortLevel,
  { readonly short: string; readonly compactZh: string; readonly full: string }
> = {
  default: createEffortMetaEntry('default'),
  minimal: createEffortMetaEntry('minimal'),
  low: createEffortMetaEntry('low'),
  medium: createEffortMetaEntry('medium'),
  high: createEffortMetaEntry('high'),
  xhigh: createEffortMetaEntry('xhigh'),
  max: createEffortMetaEntry('max'),
};

function createRailMetaEntry(rail: ModelRailFilter): { readonly title: string; readonly tooltip: string } {
  return {
    get title() { return i18n.t(`composer:modelSelector.rail.${rail}`); },
    get tooltip() { return i18n.t(`composer:modelSelector.rail.${rail}`); },
  };
}

export const MODEL_RAIL_META: Record<ModelRailFilter, { readonly title: string; readonly tooltip: string }> = {
  recent: createRailMetaEntry('recent'),
  favorites: createRailMetaEntry('favorites'),
  routes: createRailMetaEntry('routes'),
  all: createRailMetaEntry('all'),
  agy: createRailMetaEntry('agy'),
  'claude-code': createRailMetaEntry('claude-code'),
};

function createPermissionMetaEntry(
  mode: PermissionMode,
  requiresConfirm?: boolean,
): { readonly short: string; readonly label: string; readonly hint: string; readonly requiresConfirm?: boolean } {
  return {
    get short() { return i18n.t(`composer:permissionMode.${mode}.short`); },
    get label() { return i18n.t(`composer:permissionMode.${mode}.label`); },
    get hint() { return i18n.t(`composer:permissionMode.${mode}.hint`); },
    ...(requiresConfirm ? { requiresConfirm } : {}),
  };
}

export const PERMISSION_MODE_META: Record<
  PermissionMode,
  { readonly short: string; readonly label: string; readonly hint: string; readonly requiresConfirm?: boolean }
> = {
  default: createPermissionMetaEntry('default'),
  'accept-edits': createPermissionMetaEntry('accept-edits'),
  auto: createPermissionMetaEntry('auto'),
  bypass: createPermissionMetaEntry('bypass', true),
};
