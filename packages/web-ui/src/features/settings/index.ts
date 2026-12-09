/**
 * Purpose: Public barrel export for the Phase 5/6 SettingsView feature module.
 * Context: Exposes SettingsView, GeneralSettingsSection, EnginesSettingsSection, ModelsCatalogTable, and tokenAutocomplete helpers.
 * Exports/Usage: Import SettingsView and pure autocomplete helpers from './features/settings/index.ts'.
 * Prerequisites: ./SettingsView.tsx, ./EnginesSettingsSection.tsx, ./tokenAutocomplete.ts.
 */
export { SettingsView } from './SettingsView.tsx';
export { DaemonSettingsSection } from './DaemonSettingsSection.tsx';
export { GeneralSettingsSection } from './GeneralSettingsSection.tsx';
export { EnginesSettingsSection } from './EnginesSettingsSection.tsx';
export { ProviderRailSidebar } from './ProviderRailSidebar.tsx';
export { CustomProviderDetailPane } from './CustomProviderDetailPane.tsx';
export { AntigravityDetailPane } from './AntigravityDetailPane.tsx';
export {
  filterAgyCatalogModels,
  isProviderSelectionMatch,
  reconcileProviderSelection,
  resolveDefaultProviderSelection,
  resolveProviderBadgeInitial,
  type ProviderSelection,
} from './providerSplitModel.ts';
export { ModelsCatalogTable } from './ModelsCatalogTable.tsx';
export { AntigravityTokenImportPanel, ClaudeProviderImportPanel } from './TokenImportPanels.tsx';
export { ClaudeProviderEditor, type ClaudeProviderEditorProps } from './ClaudeProviderEditor.tsx';
export {
  CLAUDE_PROVIDER_PRESETS,
  addManualClaudeModel,
  applySnippetToClaudeDraft,
  buildFetchModelsInput,
  countEnabledClaudeModels,
  createEmptyClaudeProviderDraft,
  draftToClaudeProviderProfile,
  filterClaudeProviderModels,
  getClaudeProviderPreset,
  maskProviderCredential,
  mergeFetchedClaudeModels,
  normalizeClaudeProviderBaseUrl,
  profileToClaudeProviderDraft,
  setFilteredClaudeModelsEnabled,
  toggleClaudeModelEnabled,
  validateClaudeProviderDraft,
  type ClaudeProviderDraft,
  type ClaudeProviderPresetMeta,
} from './claudeProviderModel.ts';
export { InlineSessionImportSection } from './InlineSessionImportSection.tsx';
export {
  maskSecretValue,
  parseAntigravityImportToken,
  parseClaudeEnvSnippet,
  stripWrappingQuotes,
  type AntigravityTokenParseResult,
  type ClaudeEnvParseResult,
  type NormalizedAntigravityOAuthObject,
} from './tokenAutocomplete.ts';
