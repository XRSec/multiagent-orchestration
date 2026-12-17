/**
 * Purpose: Pure helpers for conversation row metadata (7-color tags, mute), deep links, export, and sidebar keyboard shortcuts.
 * Context: Zero .tsx imports so Node >= 22.18 type-stripping tests can import directly while .tsx callers pass showToast.
 * Exports/Usage: Export CONVERSATION_LABEL_COLORS, metadata selectors, deep-link builders/parsers, export helper, and useSidebarConversationShortcuts.
 * Prerequisites: React 19, ../../types/index.ts, ../../store/daemonStore.ts, ../chat/conversationExport.ts.
 */
import { useEffect } from 'react';
import { i18n } from '../../i18n/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildConversationDeepLink, readConvIdFromSearch } from '../../utils/deepLinks.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  resolveConversationNotificationConfig,
  type ChatMessageRecord,
  type ConversationRecord,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  buildConversationExportFilename,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from '../chat/conversationExport.ts';

export const CONVERSATION_LABEL_COLORS = [
  { id: 'red', get label() { return i18n.t('sidebar:rowActions.colors.red'); }, hex: '#ef4444' },
  { id: 'orange', get label() { return i18n.t('sidebar:rowActions.colors.orange'); }, hex: '#f97316' },
  { id: 'yellow', get label() { return i18n.t('sidebar:rowActions.colors.yellow'); }, hex: '#eab308' },
  { id: 'green', get label() { return i18n.t('sidebar:rowActions.colors.green'); }, hex: '#22c55e' },
  { id: 'blue', get label() { return i18n.t('sidebar:rowActions.colors.blue'); }, hex: '#3b82f6' },
  { id: 'purple', get label() { return i18n.t('sidebar:rowActions.colors.purple'); }, hex: '#a855f7' },
  { id: 'brown', get label() { return i18n.t('sidebar:rowActions.colors.brown'); }, hex: '#a16207' },
] as const;

export type ConversationLabelColor = (typeof CONVERSATION_LABEL_COLORS)[number]['id'];
export type SidebarConversationShortcutAction = 'archive' | 'trash' | 'tag';

export interface SidebarNotifyPayload {
  readonly kind: 'info' | 'success' | 'warning' | 'error';
  readonly title: string;
  readonly detail?: string;
}

export type SidebarNotifyFn = (payload: SidebarNotifyPayload) => void;

const LABEL_COLOR_MAP = new Map<string, (typeof CONVERSATION_LABEL_COLORS)[number]>(
  CONVERSATION_LABEL_COLORS.map((c) => [c.id, c]),
);

export function getConversationMuted(conv: Pick<ConversationRecord, 'meta'>): boolean {
  return resolveConversationNotificationConfig(conv.meta).level === 'muted';
}

export function getConversationLabelColor(conv: Pick<ConversationRecord, 'meta'>): ConversationLabelColor | null {
  const raw = conv.meta?.labelColor;
  if (typeof raw !== 'string') return null;
  return LABEL_COLOR_MAP.has(raw) ? (raw as ConversationLabelColor) : null;
}

export function getConversationLabelColorMeta(
  color: ConversationLabelColor | null,
): (typeof CONVERSATION_LABEL_COLORS)[number] | null {
  if (!color) return null;
  return LABEL_COLOR_MAP.get(color) ?? null;
}

export function getConversationLabelColorHex(color: ConversationLabelColor | null): string | null {
  return getConversationLabelColorMeta(color)?.hex ?? null;
}

export function getNextConversationLabelColor(
  current: ConversationLabelColor | null,
): ConversationLabelColor | null {
  if (!current) return CONVERSATION_LABEL_COLORS[0].id;
  const idx = CONVERSATION_LABEL_COLORS.findIndex((c) => c.id === current);
  if (idx < 0 || idx === CONVERSATION_LABEL_COLORS.length - 1) return null;
  return CONVERSATION_LABEL_COLORS[idx + 1].id;
}

export { buildConversationDeepLink, readConvIdFromSearch };

export function openConversationInNewTab(conversationId: string): void {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return;
  window.open(buildConversationDeepLink(conversationId), '_blank', 'noopener,noreferrer');
}

export { copyTextToClipboard };

export function exportConversationFromSidebar(input: {
  readonly conversation: ConversationRecord;
  readonly messages: readonly ChatMessageRecord[];
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly onNotify?: SidebarNotifyFn;
}): boolean {
  const markdown = formatConversationMarkdown({
    conversation: input.conversation,
    messages: input.messages,
    partners: input.partners,
  });
  const filename = buildConversationExportFilename(input.conversation.title, input.conversation.id);
  const ok = downloadMarkdownFile(filename, markdown);
  input.onNotify?.(
    ok
      ? { kind: 'success', title: i18n.t('sidebar:rowActions.exportSuccess'), detail: filename }
      : { kind: 'error', title: i18n.t('sidebar:rowActions.exportFailed') },
  );
  return ok;
}

interface EditableTargetLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ATTRS = new Set(['', 'true', 'plaintext-only']);

export function isSidebarShortcutEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as EditableTargetLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (EDITABLE_TAGS.has(tag) || el.isContentEditable === true) return true;
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (attr !== null && EDITABLE_ATTRS.has(attr)) return true;
  return Boolean(typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""]'));
}

export interface ShortcutKeyEventLike {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly target?: unknown;
}

const UNSHIFTED_SHORTCUT_KEYS: Readonly<Record<string, SidebarConversationShortcutAction>> = {
  e: 'archive',
  t: 'tag',
};

function isShortcutBlocked(event: ShortcutKeyEventLike): boolean {
  return Boolean(event.defaultPrevented || event.isComposing || event.altKey)
    || !(event.metaKey || event.ctrlKey)
    || isSidebarShortcutEditableTarget(event.target);
}

export function resolveSidebarConversationShortcutAction(
  event: ShortcutKeyEventLike,
): SidebarConversationShortcutAction | null {
  if (isShortcutBlocked(event)) return null;
  const key = event.key.toLowerCase();
  if (event.shiftKey) return key === 'backspace' || key === 'delete' ? 'trash' : null;
  return UNSHIFTED_SHORTCUT_KEYS[key] ?? null;
}

function hasBlockingModalOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector('.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-slot-picker-popover'),
  );
}

function executeShortcutAction(
  action: SidebarConversationShortcutAction,
  conv: ConversationRecord,
  onNotify?: SidebarNotifyFn,
  onTrash?: (conv: ConversationRecord) => void,
): void {
  if (action === 'archive') {
    const nextArchived = !conv.archivedAt;
    void daemonStore.setConversationArchived(conv.id, nextArchived);
    onNotify?.({ kind: 'info', title: i18n.t(nextArchived ? 'sidebar:rowActions.archivedToast' : 'sidebar:rowActions.unarchivedToast'), detail: conv.title });
    return;
  }
  if (action === 'trash') {
    if (onTrash) {
      onTrash(conv);
      return;
    }
    void daemonStore.trashConversation(conv.id);
    onNotify?.({ kind: 'info', title: i18n.t('sidebar:rowActions.trashedToast'), detail: conv.title });
    return;
  }
  const nextColor = getNextConversationLabelColor(getConversationLabelColor(conv));
  const colorMeta = getConversationLabelColorMeta(nextColor);
  void daemonStore.updateConversationMeta(conv.id, { labelColor: nextColor });
  onNotify?.({
    kind: 'info',
    title: colorMeta ? i18n.t('sidebar:rowActions.labeledToast', { label: colorMeta.label }) : i18n.t('sidebar:rowActions.clearedLabelToast'),
    detail: conv.title,
  });
}

export function useSidebarConversationShortcuts(
  activeConversation: ConversationRecord | null,
  onNotify?: SidebarNotifyFn,
  onTrash?: (conv: ConversationRecord) => void,
): void {
  useEffect(() => {
    if (!activeConversation || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (hasBlockingModalOverlay()) return;
      const action = resolveSidebarConversationShortcutAction(event);
      if (!action) return;
      event.preventDefault();
      executeShortcutAction(action, activeConversation, onNotify, onTrash);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeConversation, onNotify, onTrash]);
}
