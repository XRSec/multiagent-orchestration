/**
 * Purpose: Pure helpers for conversation row metadata (7-color tags, mute), deep links, export, and sidebar keyboard shortcuts.
 * Context: Zero .tsx imports so Node >= 22.18 type-stripping tests can import directly while .tsx callers pass showToast.
 * Exports/Usage: Export CONVERSATION_LABEL_COLORS, metadata selectors, deep-link builders/parsers, export helper, and useSidebarConversationShortcuts.
 * Prerequisites: React 19, ../../types/index.ts, ../../store/daemonStore.ts, ../chat/conversationExport.ts.
 */
import { useEffect } from 'react';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type {
  ChatMessageRecord,
  ConversationRecord,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  buildConversationExportFilename,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from '../chat/conversationExport.ts';

export const CONVERSATION_LABEL_COLORS = [
  { id: 'red', label: '红色', hex: '#ef4444' },
  { id: 'orange', label: '橙色', hex: '#f97316' },
  { id: 'yellow', label: '黄色', hex: '#eab308' },
  { id: 'green', label: '绿色', hex: '#22c55e' },
  { id: 'blue', label: '蓝色', hex: '#3b82f6' },
  { id: 'purple', label: '紫色', hex: '#a855f7' },
  { id: 'brown', label: '棕色', hex: '#a16207' },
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
  return conv.meta?.muted === true;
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

export function buildConversationDeepLink(
  conversationId: string,
  origin?: string,
  pathname?: string,
): string {
  const resolvedOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const resolvedPath = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  return `${resolvedOrigin}${resolvedPath}?conv=${encodeURIComponent(conversationId)}`;
}

export function readConvIdFromSearch(search: string): string | null {
  if (!search) return null;
  try {
    const raw = new URLSearchParams(search).get('conv');
    const clean = raw?.trim() ?? '';
    return clean.length > 0 ? clean : null;
  } catch {
    return null;
  }
}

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
      ? { kind: 'success', title: '已导出对话 Markdown', detail: filename }
      : { kind: 'error', title: '导出对话失败' },
  );
  return ok;
}

interface EditableTargetLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export function isSidebarShortcutEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as EditableTargetLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (attr === '' || attr === 'true' || attr === 'plaintext-only') return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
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

export function resolveSidebarConversationShortcutAction(
  event: ShortcutKeyEventLike,
): SidebarConversationShortcutAction | null {
  if (event.defaultPrevented || event.isComposing || event.altKey) return null;
  if (!(event.metaKey || event.ctrlKey)) return null;
  if (isSidebarShortcutEditableTarget(event.target)) return null;
  const key = event.key.toLowerCase();
  if (!event.shiftKey && key === 'e') return 'archive';
  if (event.shiftKey && (key === 'backspace' || key === 'delete')) return 'trash';
  if (!event.shiftKey && key === 't') return 'tag';
  return null;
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
): void {
  if (action === 'archive') {
    const nextArchived = !conv.archivedAt;
    void daemonStore.setConversationArchived(conv.id, nextArchived);
    onNotify?.({ kind: 'info', title: nextArchived ? '已归档对话' : '已取消归档', detail: conv.title });
    return;
  }
  if (action === 'trash') {
    void daemonStore.trashConversation(conv.id);
    onNotify?.({ kind: 'info', title: '已移入垃圾篓', detail: conv.title });
    return;
  }
  const nextColor = getNextConversationLabelColor(getConversationLabelColor(conv));
  const colorMeta = getConversationLabelColorMeta(nextColor);
  void daemonStore.updateConversationMeta(conv.id, { labelColor: nextColor });
  onNotify?.({
    kind: 'info',
    title: colorMeta ? `已标记「${colorMeta.label}」标签` : '已清除对话标签',
    detail: conv.title,
  });
}

export function useSidebarConversationShortcuts(
  activeConversation: ConversationRecord | null,
  onNotify?: SidebarNotifyFn,
): void {
  useEffect(() => {
    if (!activeConversation || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (hasBlockingModalOverlay()) return;
      const action = resolveSidebarConversationShortcutAction(event);
      if (!action) return;
      event.preventDefault();
      executeShortcutAction(action, activeConversation, onNotify);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeConversation, onNotify]);
}
