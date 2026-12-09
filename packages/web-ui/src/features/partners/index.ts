/**
 * Purpose: Feature barrel export for Cindy Master-Detail Partners Settings, legacy Workshop components, and pure helpers.
 * Context: Exposes PartnersView, PartnerRosterRail, PartnerSettingsPanel, CreatePartnerDialog, and pure helpers.
 * Exports/Usage: Import PartnersView and partner helpers from './features/partners/index.ts'.
 * Prerequisites: ./PartnersView.tsx, ./PartnerRosterRail.tsx, ./PartnerSettingsPanel.tsx, ./CreatePartnerDialog.tsx.
 */
export { PartnersView } from './PartnersView.tsx';
export { PartnerRosterRail, type PartnerRosterRailProps } from './PartnerRosterRail.tsx';
export { PartnerSettingsPanel, type PartnerSettingsPanelProps } from './PartnerSettingsPanel.tsx';
export { PartnerSettingsDrawer } from './PartnerSettingsDrawer.tsx';
export { CreatePartnerDialog, type CreatePartnerDialogProps } from './CreatePartnerDialog.tsx';
export {
  closePartnerSettingsDrawer,
  getPartnerDrawerId,
  openPartnerInHub,
  openPartnerSettingsDrawer,
  requestPartnerSettingsNavigation,
  subscribePartnerDrawer,
} from './partnerNavTarget.ts';
export { PartnerCard, type PartnerCardProps } from './PartnerCard.tsx';
export { PartnerSoulDrawer, type PartnerSoulDrawerProps } from './PartnerSoulDrawer.tsx';
export { PartnerEditorDrawer, type PartnerEditorDrawerProps } from './PartnerEditorDrawer.tsx';
export { PartnerMcpEditor, type PartnerMcpEditorProps } from './PartnerMcpEditor.tsx';
export {
  COMMON_NATIVE_TOOLS,
  READONLY_TOOL_PRESET,
  clonePartnerDraft,
  countSoulMetrics,
  createBlankPartnerDraft,
  createMcpDraftRow,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  inferPartnerHarness,
  slugifyPartnerId,
  validatePartnerDraft,
  type McpServerDraftRow,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';
export {
  PARTNER_CAPABILITY_FOLD_LIMIT,
  PARTNER_SETTINGS_MENU_ITEMS,
  conversationInvolvesPartner,
  filterPartnerRoutines,
  groupPartnerProjects,
  partnerIdMatches,
  reconcileSelectedPartnerId,
  formatCatalogOrRouteLabel,
  resolvePartnerMenuSummaries,
  searchPartnerHistory,
  sortAndFoldCapabilities,
  type CapabilityToggleItem,
  type FoldedCapabilityGroup,
  type PartnerHistoryItem,
  type PartnerMenuSummaryInput,
  type PartnerProjectGroup,
  type PartnerSettingsMenuItem,
  type PartnerSettingsPageId,
  type PartnerSubPageId,
} from './partnerSettingsModel.ts';
export {
  filterPartners,
  parseSoulMarkdown,
  resolvePartnerLaunchSpec,
  tokenizeSoulInline,
  type PartnerHarnessFilter,
  type PartnerLaunchSpec,
  type SoulBlock,
  type SoulInlineToken,
} from './partnerSoulMarkdown.ts';
export {
  filterSelectablePartners,
  isGuideOnlyPartner,
  isSelectablePartner,
  type GuideOnlyPartnerLike,
} from './partnerVisibility.ts';
