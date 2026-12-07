/**
 * Purpose: Public barrel entrypoint for ThreadDrawer, PermissionTicketCard, TaskHandoffCard, HandoffCreateDialog, and InlineCards.
 * Context: Preserves all existing Wave 2/Wave 3 exports while adding HandoffCreateDialog to the public barrel.
 * Exports/Usage: Import ThreadDrawer, ConversationInlineCards, PermissionTicketCard, TaskHandoffCard, and HandoffCreateDialog.
 * Prerequisites: ./ThreadDrawer.tsx, ./PermissionTicketCard.tsx, ./TaskHandoffCard.tsx, ./HandoffCreateDialog.tsx, ./ConversationInlineCards.tsx.
 */
export { ThreadDrawer, type ThreadDrawerProps } from './ThreadDrawer.tsx';
export { PermissionTicketCard, type PermissionTicketCardProps } from './PermissionTicketCard.tsx';
export { TaskHandoffCard, type TaskHandoffCardProps } from './TaskHandoffCard.tsx';
export { HandoffCreateDialog, type HandoffCreateDialogProps } from './HandoffCreateDialog.tsx';
export {
  ConversationInlineCards,
  type ConversationInlineCardsProps,
} from './ConversationInlineCards.tsx';
export {
  buildPermissionActionPlan,
  DELIVERY_MODE_LABELS,
  filterAndSortHandoffs,
  HANDOFF_STATUS_META,
  pickDefaultHandoffPartners,
  resolvePartnerLabel,
  resolvePermissionStatusMeta,
  WAKE_KIND_LABELS,
  type LocalPermissionResolution,
  type PermissionButtonSpec,
  type StatusDisplayMeta,
} from './threadsCardsModel.ts';
