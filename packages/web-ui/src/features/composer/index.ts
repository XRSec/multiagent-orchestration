/**
 * Purpose: Barrel entry point for Wave 2 Composer & Live Checklist feature module.
 * Context: Re-exports ComposerBar, ComposerSendButton, MentionPicker, and pure DOM-free composerModel helpers.
 * Exports/Usage: Import ComposerBar, ComposerBarProps, extractMentionsFromText, buildLiveChecklistState, and model types.
 * Prerequisites: ./ComposerBar.tsx, ./ComposerSendButton.tsx, ./MentionPicker.tsx, and ./composerModel.ts.
 */
export { AttachmentStrip, type AttachmentStripProps } from './AttachmentStrip.tsx';
export { ComposerAddButton, type ComposerAddButtonProps, type ComposerAddMenuAction } from './ComposerAddButton.tsx';
export { ComposerBar, type ComposerBarProps } from './ComposerBar.tsx';
export { ComposerSendButton, type ComposerSendButtonProps } from './ComposerSendButton.tsx';
export { MentionPicker, type MentionPickerProps } from './MentionPicker.tsx';
export { SlashCommandPalette, type SlashCommandPaletteProps } from './SlashCommandPalette.tsx';
export {
  MAX_REQUESTED_SKILLS,
  detectInlineSlashQuery,
  extractRequestedSkillsFromText,
  filterSlashPaletteEntries,
  formatSkillSourceBadge,
  mergeAvailableComposerSkills,
  replaceInlineSlashQuery,
  type FilteredSlashPaletteEntries,
  type InlineSlashQueryMatch,
  type SlashPaletteFlatItem,
} from './composerSkills.ts';
export {
  MAX_IMAGE_ATTACHMENTS,
  isSupportedImageMimeType,
  parseClipboardImageFiles,
  readImageAttachment,
  stripDataUrlPrefix,
  useImageAttachments,
} from './useImageAttachments.ts';
export {
  MAX_CHECKLIST_ROWS,
  buildChecklistView,
  buildDraftScopeKey,
  buildLiveChecklistState,
  buildQuotedContent,
  detectActiveMentionQuery,
  extractMentionsFromText,
  filterMentionCandidates,
  filterVisibleComposerDispatches,
  formatDispatchBadgeLabel,
  insertMentionAtCursor,
  insertMentionToken,
  insertTriggerTokenAtCursor,
  parseMentionQuery,
  type ChecklistRow,
  type ChecklistRowStatus,
  type LiveChecklistState,
  type MentionCandidate,
  type MentionQueryMatch,
} from './composerModel.ts';
export { ComposerLinkRefStrip } from './ComposerLinkRefStrip.tsx';
export { ComposerRichEditor } from './ComposerRichEditor.tsx';
export { ChatComposerShell, type ChatComposerImageAttachments, type ChatComposerShellProps } from './ChatComposerShell.tsx';
export type {
  ComposerEditorElement,
  ComposerEditorHandle,
  ComposerRichEditorProps,
} from './composerEditorHandle.ts';
export { removeInlineSkillFromDraft } from './composerSkills.ts';
