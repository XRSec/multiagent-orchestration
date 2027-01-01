/**
 * Purpose: Barrel export for UnifiedModelSelector, EffortSlider, and pure model-selector helpers.
 * Context: Consumed by HeroComposer, ConversationHeaderBar/ComposerBar, PartnerEditorDrawer, and unit tests.
 * Exports/Usage: Import UnifiedModelSelector, EffortSlider, and pure helpers from './features/model-selector/index.ts'.
 * Prerequisites: ./UnifiedModelSelector.tsx, ./EffortSlider.tsx, ./modelSelectorModel.ts.
 */
export {
  UnifiedModelSelector,
  type ModelSelectorPartnerOption,
  type ModelSelectorPartnerPickerProps,
  type PartnerPickerMode,
  type UnifiedModelSelectionPatch,
  type UnifiedModelSelectorProps,
} from './UnifiedModelSelector.tsx';
export { EffortSlider, type EffortSliderProps } from './EffortSlider.tsx';
export {
  PERMISSION_MODE_ICONS,
  PERMISSION_MODE_ORDER,
  PermissionModeOptionList,
} from './PermissionModeList.tsx';
export {
  EFFORT_META,
  FALLBACK_CATALOG_MODELS,
  MODEL_RAIL_ITEMS,
  MODEL_RAIL_META,
  PERMISSION_MODE_META,
  buildModelSelectionPatch,
  filterModelsByRail,
  formatEffortCompactLabel,
  formatEffortShortLabel,
  formatEngineQuotaSummary,
  isDefaultInheritModelId,
  isFastModeSupportedModel,
  isModelEntryCompatibleWithEngine,
  normalizeEffortStops,
  partitionDirectVsOrchestrator,
  resolveEffectiveCatalog,
  resolveEffectiveEffort,
  resolveFastModeControlState,
  resolveModelRowTrailingTuple,
  resolvePermissionModeSelection,
  resolveRailHeaderTitle,
  resolveRailModelList,
  resolveSelectorTriggerSummary,
  resolveUltracodeControlState,
  sortCatalogModels,
  type FastModeControlState,
  type ModelRailFilter,
  type ModelRowTrailingTuple,
  type SelectorTriggerSummary,
  type UltracodeControlState,
} from './modelSelectorModel.ts';
