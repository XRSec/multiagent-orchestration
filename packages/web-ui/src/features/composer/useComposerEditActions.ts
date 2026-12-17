/**
 * Purpose: Composer focus subscription and queue/message edit-mode lifecycle hooks for useComposerState.
 * Context: Coordinates queueEditStore and messageEditStore actions while preserving reply quotes, attachments, and mentions.
 * Exports/Usage: Export useComposerFocusSubscription, useComposerQueueEditActions, and useComposerMessageEditActions.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./composerFocusBus.ts, ./queueEditStore.ts, ./messageEditStore.ts.
 */
import { useCallback, useEffect, useState, type RefObject } from 'react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ImageAttachment } from '../../types/index.ts';
import type { ComposerEditorElement } from './composerEditorHandle.ts';
import { subscribeComposerFocus } from './composerFocusBus.ts';
import { buildQuotedContent, extractMentionsFromText } from './composerModel.ts';
import { extractRequestedSkillsFromText } from './composerSkills.ts';
import {
  cancelMessageEdit,
  cancelMessageEditIfIdle,
  reconcileMessageEditWithMessages,
  submitMessageEdit,
  useMessageEditTarget,
} from './messageEditStore.ts';
import {
  cancelQueueItemEdit,
  pullBackActiveQueueEditToDraft,
  saveActiveQueueEdit,
  useQueueEditTarget,
} from './queueEditStore.ts';

export function useComposerFocusSubscription(
  scopeKey: string,
  textareaRef: RefObject<ComposerEditorElement | null>,
  setCursorPos: (pos: number) => void,
): void {
  useEffect(() => subscribeComposerFocus(scopeKey, () => {
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
      setCursorPos(end);
    });
  }), [scopeKey, textareaRef, setCursorPos]);
}

export function useComposerQueueEditActions(params: {
  scopeKey: string;
  draft: string;
  setCursorPos: (pos: number) => void;
  setSendError: (err: string | null) => void;
}) {
  const { scopeKey, draft, setCursorPos, setSendError } = params;
  const queueEditTarget = useQueueEditTarget(scopeKey);
  const [queueEditBusy, setQueueEditBusy] = useState(false);

  const saveQueueEdit = useCallback(async () => {
    if (!queueEditTarget || queueEditBusy) return;
    setQueueEditBusy(true);
    setSendError(null);
    try {
      const outcome = await saveActiveQueueEdit(scopeKey, draft);
      if (outcome === 'empty') setSendError(i18n.t('composer:queueEdit.emptyError'));
      else if (outcome === 'saved') setCursorPos(queueEditTarget.stashedDraft.length);
    } catch (err) {
      setSendError(err instanceof Error && err.message.trim() ? err.message : i18n.t('composer:queueEdit.updateError'));
    } finally { setQueueEditBusy(false); }
  }, [queueEditTarget, queueEditBusy, scopeKey, draft, setCursorPos, setSendError]);

  const cancelQueueEdit = useCallback(() => {
    if (!queueEditTarget || queueEditBusy) return;
    setSendError(null);
    const restored = cancelQueueItemEdit(scopeKey);
    if (restored) setCursorPos(restored.stashedDraft.length);
  }, [queueEditTarget, queueEditBusy, scopeKey, setCursorPos, setSendError]);

  const pullBackQueueEditToDraft = useCallback(async () => {
    if (!queueEditTarget || queueEditBusy) return;
    setQueueEditBusy(true);
    setSendError(null);
    try { await pullBackActiveQueueEditToDraft(scopeKey); }
    catch (err) { setSendError(err instanceof Error && err.message.trim() ? err.message : i18n.t('composer:queueEdit.pullBackError')); }
    finally { setQueueEditBusy(false); }
  }, [queueEditTarget, queueEditBusy, scopeKey, setSendError]);

  return { queueEditTarget, queueEditBusy, saveQueueEdit, cancelQueueEdit, pullBackQueueEditToDraft };
}

export interface UseComposerMessageEditParams {
  scopeKey: string;
  conversationId: string;
  threadId: string | null;
  draftText: string;
  messages: ReadonlyArray<{ id: string }>;
  memberPartnerIds: readonly string[];
  availableSkillIds: readonly string[];
  attachments: readonly ImageAttachment[];
  clearAttachments: () => void;
  setCursorPos: (pos: number) => void;
  setSendError: (err: string | null) => void;
  setShowReceipts: (show: boolean) => void;
}

export function useComposerMessageEditActions(params: UseComposerMessageEditParams) {
  const {
    scopeKey, conversationId, threadId, draftText, messages,
    memberPartnerIds, availableSkillIds, attachments, clearAttachments, setCursorPos, setSendError, setShowReceipts,
  } = params;
  const messageEditTarget = useMessageEditTarget(scopeKey);

  useEffect(() => { reconcileMessageEditWithMessages(scopeKey, messages); }, [scopeKey, messages]);
  useEffect(() => () => { cancelMessageEditIfIdle(scopeKey); }, [scopeKey]);

  const sendEditedMessage = useCallback(async (trimmedText: string) => {
    const liveReplyTarget = daemonStore.getState().replyTargetByScope[scopeKey] ?? null;
    const content = buildQuotedContent(trimmedText, liveReplyTarget);
    const mentions = extractMentionsFromText(trimmedText, memberPartnerIds);
    const requestedSkills = extractRequestedSkillsFromText(trimmedText, availableSkillIds);
    await daemonStore.sendMessage({
      conversationId, threadId, content, mentions, deliveryMode: 'queue',
      ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    clearAttachments();
    setCursorPos(0);
    setShowReceipts(true);
  }, [scopeKey, conversationId, threadId, memberPartnerIds, availableSkillIds, attachments, clearAttachments, setCursorPos, setShowReceipts]);

  const handleCancelMessageEdit = useCallback(() => {
    if (!messageEditTarget || messageEditTarget.submitting) return;
    setSendError(null);
    if (cancelMessageEdit(scopeKey)) setCursorPos(messageEditTarget.stashedDraft.length);
  }, [messageEditTarget, scopeKey, setCursorPos, setSendError]);

  const handleSubmitMessageEdit = useCallback(async () => {
    setSendError(null);
    await submitMessageEdit(scopeKey, { draftText, sendEditedMessage });
  }, [scopeKey, draftText, sendEditedMessage, setSendError]);

  const handleAbortAndResendMessageEdit = useCallback(async () => {
    setSendError(null);
    await submitMessageEdit(scopeKey, { draftText, abortActive: true, sendEditedMessage });
  }, [scopeKey, draftText, sendEditedMessage, setSendError]);

  return {
    messageEditTarget,
    cancelMessageEdit: handleCancelMessageEdit,
    submitMessageEdit: handleSubmitMessageEdit,
    abortAndResendMessageEdit: handleAbortAndResendMessageEdit,
  };
}

export function useComposerEditModeHandlers(params: {
  queueEdit: ReturnType<typeof useComposerQueueEditActions>;
  messageEdit: ReturnType<typeof useComposerMessageEditActions>;
  fallbackSend: () => Promise<void>;
}) {
  const { queueEdit, messageEdit, fallbackSend } = params;
  const handleSend = useCallback(() => {
    if (queueEdit.queueEditTarget) return queueEdit.saveQueueEdit();
    return messageEdit.messageEditTarget ? messageEdit.submitMessageEdit() : fallbackSend();
  }, [queueEdit.queueEditTarget, queueEdit.saveQueueEdit, messageEdit.messageEditTarget, messageEdit.submitMessageEdit, fallbackSend]);

  const handleEscape = useCallback(() => {
    if (queueEdit.queueEditTarget) { queueEdit.cancelQueueEdit(); return true; }
    if (messageEdit.messageEditTarget) { messageEdit.cancelMessageEdit(); return true; }
    return false;
  }, [queueEdit.queueEditTarget, queueEdit.cancelQueueEdit, messageEdit.messageEditTarget, messageEdit.cancelMessageEdit]);

  return { handleSend, handleEscape };
}
