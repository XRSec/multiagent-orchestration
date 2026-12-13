/**
 * Purpose: Public barrel entrypoint for the Track T95 Global Attention Inbox feature.
 * Context: Re-exports pure priority queue selectors, store-bound navigation actions, AttentionInboxButton, and AttentionInboxPopover.
 * Exports/Usage: Import attention selectors and components from './features/attention/index.ts'.
 * Prerequisites: ./attentionInboxModel.ts, ./attentionInboxActions.ts, ./AttentionInboxButton.tsx, ./AttentionInboxPopover.tsx.
 */
export {
  ATTENTION_FILTER_TABS,
  ATTENTION_PRIORITY,
  blockingCount,
  collectAttentionItems,
  filterAttentionItems,
  isFocusNextAttentionShortcut,
  pickNextAttentionItem,
  summarizeAttentionInbox,
  totalCount,
  type AttentionDispatchJobLike,
  type AttentionFilterMode,
  type AttentionFilterTab,
  type AttentionInboxSummary,
  type AttentionItem,
  type AttentionItemKind,
  type AttentionPendingQuestionLike,
  type AttentionPriority,
  type AttentionSourceState,
} from './attentionInboxModel.ts';
export {
  focusNextAttentionItem,
  navigateToAttentionItem,
  type AttentionNavigationDeps,
} from './attentionInboxActions.ts';
export { AttentionInboxButton, resolveAttentionBadgeTone, type AttentionBadgeTone } from './AttentionInboxButton.tsx';
export {
  AttentionInboxPopover,
  type AttentionAnchorRect,
  type AttentionInboxPopoverProps,
} from './AttentionInboxPopover.tsx';
