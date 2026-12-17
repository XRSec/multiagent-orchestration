/**
 * Purpose: Pure UI-triggered header actions for Markdown export, cwd copy, and mbot:// deep-link copy.
 * Context: Extracted from ConversationHeaderBar.tsx to keep ConversationHeaderBar <= 495 lines.
 * Exports/Usage: Export exportConversationMarkdownAction, copyConversationCwdAction, copySubagentLinkAction, copyConversationLinkAction.
 * Prerequisites: ../../components/ui/index.ts, ../../i18n/index.ts, ../../store/daemonStore.ts, ./conversationExport.ts.
 */
import { showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type SubagentPaneEntry,
} from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import {
  buildConversationExportFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from './conversationExport.ts';

const EMPTY_MESSAGES: ChatMessageRecord[] = [];

export function exportConversationMarkdownAction(conversation: ConversationRecord): void {
  const state = daemonStore.getState();
  const scopeKey = toScopeKey(conversation.id, state.activeThreadId);
  const messages = state.messagesByScope[scopeKey] ?? EMPTY_MESSAGES;
  const md = formatConversationMarkdown({ conversation, messages, partners: state.partners });
  downloadMarkdownFile(buildConversationExportFilename(conversation.title, conversation.id), md);
  void copyMarkdownToClipboard(md);
  showToast({ kind: 'success', title: i18n.t('chat:header.exportedTip') });
}

export function copyConversationCwdAction(cwd: string): void {
  if (!cwd) return;
  void copyTextToClipboard(cwd).then((ok) => {
    if (ok) showToast({ kind: 'success', title: i18n.t('chat:header.copiedCwd') });
  });
}

function buildEntrySubagentDeepLink(entry: SubagentPaneEntry): string {
  const leafToolCallId = entry.pathToolCallIds[entry.pathToolCallIds.length - 1] ?? entry.rootToolCallId;
  return buildMbotChatProtocolUrl({
    conversationId: entry.conversationId,
    threadId: entry.threadId,
    subagentToolCallId: leafToolCallId,
    managedRunId: entry.managedRunId,
    isCompanion: entry.kind === 'companion',
    kind: entry.kind,
  });
}

export function copySubagentLinkAction(entry: SubagentPaneEntry, onSuccess?: () => void): void {
  void copyTextToClipboard(buildEntrySubagentDeepLink(entry)).then((ok) => {
    if (!ok) return;
    showToast({ kind: 'success', title: i18n.t('chat:message.copiedMbotLink') });
    onSuccess?.();
  });
}

export function copyConversationLinkAction(conversationId: string): void {
  void copyTextToClipboard(buildMbotChatProtocolUrl({ conversationId })).then((ok) => {
    if (ok) showToast({ kind: 'success', title: i18n.t('chat:message.copiedMbotLink') });
  });
}
