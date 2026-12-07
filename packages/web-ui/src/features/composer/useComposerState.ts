/**
 * Purpose: React state and event-handler hooks for ComposerBar (drafts, IME, @mentions, checklist, steer/queue).
 * Context: Keeps every hook <= 50 lines while isolating store subscriptions and keyboard handlers safely.
 * Exports/Usage: Export useComposerState, useMentionPicker, useImeComposition, and useAutoResizeTextarea.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../types/index.ts, ./composerModel.ts.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CompositionEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { submitSideQuestion } from '../workspace-hub/btwStore.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import type {
  ActivePartnerTurn,
  ImageAttachment,
  MessageDeliveryMode,
  MessageDispatchResult,
} from '../../types/index.ts';
import {
  buildDraftScopeKey,
  buildLiveChecklistState,
  buildQuotedContent,
  detectActiveMentionQuery,
  extractMentionsFromText,
  filterMentionCandidates,
  insertMentionAtCursor,
  insertTriggerTokenAtCursor,
  parseBtwSlashSubmission,
  type MentionCandidate,
  type MentionQueryMatch,
} from './composerModel.ts';
import {
  cancelQueueItemEdit,
  pullBackActiveQueueEditToDraft,
  saveActiveQueueEdit,
  subscribeComposerFocus,
  useQueueEditTarget,
} from './queueEditStore.ts';
import { useImageAttachments } from './useImageAttachments.ts';

const EMPTY_TURNS: readonly ActivePartnerTurn[] = [];
const EMPTY_DISPATCHES: readonly MessageDispatchResult[] = [];

export function useAutoResizeTextarea(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeight: number,
): void {
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [textareaRef, value, maxHeight]);
}

export function useImeComposition(draftLength: number, setCursorPos: (pos: number) => void) {
  const composingRef = useRef(false);
  const handleCompositionStart = useCallback((_e: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = true;
  }, []);
  const handleCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      setCursorPos(e.currentTarget.selectionStart ?? draftLength);
    },
    [draftLength, setCursorPos],
  );
  return { composingRef, handleCompositionStart, handleCompositionEnd };
}

function useChecklistController(
  turns: readonly ActivePartnerTurn[],
  lastDispatches: readonly MessageDispatchResult[],
) {
  const [expanded, setExpanded] = useState(false);
  const [dispatchesCleared, setDispatchesCleared] = useState(false);
  const sawRunningRef = useRef(false);
  const hasRunningTurn = useMemo(() => turns.some((t) => t.status === 'running'), [turns]);

  useEffect(() => {
    setDispatchesCleared(false);
    sawRunningRef.current = hasRunningTurn;
  }, [lastDispatches]);

  useEffect(() => {
    if (hasRunningTurn) {
      sawRunningRef.current = true;
      return;
    }
    if (dispatchesCleared || lastDispatches.length === 0) return;
    const timer = window.setTimeout(() => setDispatchesCleared(true), sawRunningRef.current ? 450 : 1800);
    return () => window.clearTimeout(timer);
  }, [hasRunningTurn, dispatchesCleared, lastDispatches]);

  const checklistState = useMemo(
    () => buildLiveChecklistState(turns, dispatchesCleared ? EMPTY_DISPATCHES : lastDispatches),
    [turns, dispatchesCleared, lastDispatches],
  );
  return { checklistState, hasRunningTurn, expanded, toggleExpanded: useCallback(() => setExpanded((p) => !p), []) };
}

function handleMentionNavigationKey(
  event: KeyboardEvent<HTMLTextAreaElement>,
  candidates: readonly MentionCandidate[],
  activeIndex: number,
  setActiveIndex: (updater: (prev: number) => number) => void,
  onSelect: (candidate: MentionCandidate) => void,
  onDismiss: () => void,
): boolean {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setActiveIndex((prev) => (prev + 1) % candidates.length);
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
    return true;
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    const chosen = candidates[activeIndex] ?? candidates[0];
    if (chosen) onSelect(chosen);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    onDismiss();
    return true;
  }
  return false;
}

function useMentionSelectionAction(params: {
  activeQuery: MentionQueryMatch | null;
  draft: string;
  cursorPos: number;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setDismissedTrigger: (v: number | null) => void;
  onUpdateDraft: (nextText: string, nextCursorPos: number) => void;
  onPickedCandidate?: (candidate: MentionCandidate) => void;
}) {
  const { activeQuery, draft, cursorPos, textareaRef, setDismissedTrigger, onUpdateDraft, onPickedCandidate } = params;
  return useCallback(
    (candidate: MentionCandidate) => {
      if (!activeQuery) return;
      const { nextText, nextCursorPos } = insertMentionAtCursor(draft, activeQuery.triggerIndex, cursorPos, candidate.id);
      setDismissedTrigger(null);
      onUpdateDraft(nextText, nextCursorPos);
      onPickedCandidate?.(candidate);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCursorPos, nextCursorPos);
      });
    },
    [activeQuery, draft, cursorPos, textareaRef, setDismissedTrigger, onUpdateDraft, onPickedCandidate],
  );
}

export function useMentionPicker(params: {
  draft: string;
  cursorPos: number;
  candidates: readonly MentionCandidate[];
  isGroupChat: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onUpdateDraft: (nextText: string, nextCursorPos: number) => void;
  onPickedCandidate?: (candidate: MentionCandidate) => void;
}) {
  const { draft, cursorPos, candidates, isGroupChat } = params;
  const [dismissedTrigger, setDismissedTrigger] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const activeQuery = useMemo(() => detectActiveMentionQuery(draft, cursorPos), [draft, cursorPos]);
  const filteredCandidates = useMemo(
    () => (activeQuery ? filterMentionCandidates(candidates, activeQuery.query, isGroupChat) : []),
    [activeQuery, candidates, isGroupChat],
  );
  const pickerOpen =
    activeQuery !== null && activeQuery.triggerIndex !== dismissedTrigger && filteredCandidates.length > 0;

  useEffect(() => {
    setActiveIndex(0);
    if (!activeQuery || activeQuery.triggerIndex !== dismissedTrigger) setDismissedTrigger(null);
  }, [activeQuery?.triggerIndex, activeQuery?.query]);

  const dismiss = useCallback(() => {
    if (activeQuery) setDismissedTrigger(activeQuery.triggerIndex);
  }, [activeQuery]);

  const selectCandidate = useMentionSelectionAction({ ...params, activeQuery, setDismissedTrigger });
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) =>
      pickerOpen
        ? handleMentionNavigationKey(event, filteredCandidates, activeIndex, setActiveIndex, selectCandidate, dismiss)
        : false,
    [pickerOpen, filteredCandidates, activeIndex, selectCandidate, dismiss],
  );

  return { pickerOpen, filteredCandidates, activeIndex, setActiveIndex, selectCandidate, dismiss, handleKeyDown };
}

function useComposerData(conversationId: string, threadId: string | null) {
  const scopeKey = buildDraftScopeKey(conversationId, threadId);
  const draft = useDaemonStore((s) => s.draftsByScope[scopeKey] ?? '');
  const replyTarget = useDaemonStore((s) => s.replyTargetByScope[scopeKey] ?? null);
  const turnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const lastDispatches = useDaemonStore((s) => s.lastDispatchesByScope[scopeKey]) ?? EMPTY_DISPATCHES;
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId));
  const partners = useDaemonStore((s) => s.partners);

  const turns = useMemo(() => (turnsMap ? Object.values(turnsMap) : EMPTY_TURNS), [turnsMap]);
  const runningTurns = useMemo(() => turns.filter((t) => t.status === 'running'), [turns]);
  const memberPartnerIds = useMemo(() => (conversation ? conversation.members.map((m) => m.partnerId) : []), [conversation]);
  const candidates = useMemo<MentionCandidate[]>(() => {
    if (!conversation) return [];
    const byId = new Map(partners.map((p) => [p.partnerId, p]));
    return conversation.members.map((m) => ({
      id: m.partnerId,
      label: byId.get(m.partnerId)?.name ?? m.partnerId,
      subtitle: m.role === 'lead' ? `Lead · ${m.harness}` : m.harness,
    }));
  }, [conversation, partners]);

  return { draft, replyTarget, turns, runningTurns, lastDispatches, isGroupChat: conversation?.kind === 'group', memberPartnerIds, candidates };
}

function useComposerAbort(
  runningTurns: readonly ActivePartnerTurn[],
  setSendError: (err: string | null) => void,
) {
  const [abortingIds, setAbortingIds] = useState<string[]>([]);

  const handleAbortSession = useCallback(async (sessionId: string) => {
    setAbortingIds((prev) => (prev.includes(sessionId) ? prev : [...prev, sessionId]));
    try {
      await daemonStore.abortSession(sessionId);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '停止会话失败');
    } finally {
      setAbortingIds((prev) => prev.filter((id) => id !== sessionId));
    }
  }, [setSendError]);

  const handleAbortAllRunning = useCallback(async () => {
    await Promise.all(runningTurns.map((t) => handleAbortSession(t.daemonSessionId)));
  }, [runningTurns, handleAbortSession]);

  return { abortingIds, handleAbortSession, handleAbortAllRunning };
}

function tryDispatchBtwSlash(
  draft: string,
  conversationId: string,
  threadId: string | null,
  setCursorPos: (pos: number) => void,
  setSendError: (err: string | null) => void,
): boolean {
  const parsed = parseBtwSlashSubmission(draft);
  if (!parsed.matched) return false;
  daemonStore.setDraft(conversationId, threadId, '');
  setCursorPos(0);
  setSendError(null);
  openRightSidebarTab('btw');
  if (parsed.question.length > 0) {
    const baseUrl = daemonStore.getState().daemonBaseUrl;
    void submitSideQuestion(conversationId, parsed.question, { baseUrl });
  }
  return true;
}

function useComposerSend(params: {
  conversationId: string; threadId: string | null; data: ReturnType<typeof useComposerData>;
  attachments: readonly ImageAttachment[]; clearAttachments: () => void;
  deliveryMode: MessageDeliveryMode; setDeliveryMode: (mode: MessageDeliveryMode) => void; setCursorPos: (pos: number) => void;
}) {
  const { conversationId, threadId, data, attachments, clearAttachments, deliveryMode, setDeliveryMode, setCursorPos } = params;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [showReceipts, setShowReceipts] = useState(false);
  const abort = useComposerAbort(data.runningTurns, setSendError);

  const executeSend = useCallback(async (modeOverride?: MessageDeliveryMode, forceQueue = false) => {
    if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
    const content = buildQuotedContent(data.draft, data.replyTarget);
    if ((!content && attachments.length === 0) || sending) return;
    const effectiveMode: MessageDeliveryMode = forceQueue || data.runningTurns.length === 0 ? 'queue' : (modeOverride ?? deliveryMode);
    const mentions = extractMentionsFromText(data.draft, data.memberPartnerIds);
    setSending(true);
    setSendError(null);
    try {
      await daemonStore.sendMessage({
        conversationId, threadId, content, mentions, deliveryMode: effectiveMode,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      clearAttachments();
      setCursorPos(0);
      setShowReceipts(true);
    } catch (err) {
      setSendError(err instanceof Error && err.message.trim() ? err.message : '发送消息失败');
    } finally {
      setSending(false);
    }
  }, [data.draft, data.replyTarget, data.runningTurns.length, data.memberPartnerIds, attachments, clearAttachments, sending, deliveryMode, conversationId, threadId, setCursorPos]);

  const handleSend = useCallback(() => executeSend(), [executeSend]);
  const handleSendWithMode = useCallback(async (mode: MessageDeliveryMode) => {
    if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
    setDeliveryMode(mode);
    if (data.draft.trim().length > 0 || attachments.length > 0) await executeSend(mode);
  }, [setDeliveryMode, data.draft, attachments.length, executeSend, conversationId, threadId, setCursorPos]);
  const handleInterruptAndSend = useCallback(async () => {
    if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
    if ((!buildQuotedContent(data.draft, data.replyTarget) && attachments.length === 0) || sending) return;
    await abort.handleAbortAllRunning();
    await executeSend('queue', true);
  }, [data.draft, data.replyTarget, attachments.length, sending, abort.handleAbortAllRunning, executeSend, conversationId, threadId, setCursorPos]);

  return { sending, sendError, setSendError, showReceipts, setShowReceipts, ...abort, handleSend, handleSendWithMode, handleInterruptAndSend };
}

export function useImeEnterKeyDown(
  mentionKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean,
  composingRef: RefObject<boolean>,
  onSubmit: () => Promise<void>,
  onEscape?: () => boolean,
) {
  return useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mentionKeyDown(event)) return;
      if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
      if (event.key === 'Escape' && onEscape?.()) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void onSubmit();
      }
    },
    [mentionKeyDown, composingRef, onSubmit, onEscape],
  );
}

function useComposerFocusSubscription(
  scopeKey: string,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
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

function useComposerQueueEditActions(params: {
  scopeKey: string; draft: string; setCursorPos: (pos: number) => void; setSendError: (err: string | null) => void;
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
      if (outcome === 'empty') setSendError('排队消息内容不能为空');
      else if (outcome === 'saved') setCursorPos(queueEditTarget.stashedDraft.length);
    } catch (err) {
      setSendError(err instanceof Error && err.message.trim() ? err.message : '更新排队消息失败');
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
    catch (err) { setSendError(err instanceof Error && err.message.trim() ? err.message : '退回普通草稿失败'); }
    finally { setQueueEditBusy(false); }
  }, [queueEditTarget, queueEditBusy, scopeKey, setSendError]);

  return { queueEditTarget, queueEditBusy, saveQueueEdit, cancelQueueEdit, pullBackQueueEditToDraft };
}

export function useTriggerInserter(
  draft: string,
  cursorPos: number,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  updateDraft: (nextText: string, nextCursorPos?: number) => void,
) {
  const insertTrigger = useCallback(
    (trigger: '@' | '/') => {
      const el = textareaRef.current;
      const pos = el?.selectionStart ?? cursorPos;
      const { nextText, nextCursorPos } = insertTriggerTokenAtCursor(draft, pos, trigger);
      updateDraft(nextText, nextCursorPos);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCursorPos, nextCursorPos);
      });
    },
    [draft, cursorPos, textareaRef, updateDraft],
  );
  return {
    insertMentionTrigger: useCallback(() => insertTrigger('@'), [insertTrigger]),
    insertSlashTrigger: useCallback(() => insertTrigger('/'), [insertTrigger]),
  };
}

export function useComposerState(options: { conversationId: string; threadId: string | null; compact: boolean }) {
  const { conversationId, threadId, compact } = options;
  const scopeKey = buildDraftScopeKey(conversationId, threadId);
  const data = useComposerData(conversationId, threadId);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [deliveryMode, setDeliveryMode] = useState<MessageDeliveryMode>('queue');
  const ime = useImeComposition(data.draft.length, setCursorPos);
  const imageAttachments = useImageAttachments();

  useAutoResizeTextarea(textareaRef, data.draft, compact ? 120 : 168);
  useComposerFocusSubscription(scopeKey, textareaRef, setCursorPos);
  const checklist = useChecklistController(data.turns, data.lastDispatches);
  const detectedMentions = useMemo(() => extractMentionsFromText(data.draft, data.memberPartnerIds), [data.draft, data.memberPartnerIds]);
  const actions = useComposerSend({
    conversationId, threadId, data, attachments: imageAttachments.attachments,
    clearAttachments: imageAttachments.clearAttachments, deliveryMode, setDeliveryMode, setCursorPos,
  });
  const queueEdit = useComposerQueueEditActions({ scopeKey, draft: data.draft, setCursorPos, setSendError: actions.setSendError });

  const updateDraft = useCallback((nextText: string, nextCursorPos?: number) => {
    actions.setSendError(null);
    actions.setShowReceipts(false);
    daemonStore.setDraft(conversationId, threadId, nextText);
    if (nextCursorPos !== undefined) setCursorPos(nextCursorPos);
  }, [conversationId, threadId, actions.setSendError, actions.setShowReceipts]);

  const { insertMentionTrigger, insertSlashTrigger } = useTriggerInserter(data.draft, cursorPos, textareaRef, updateDraft);
  const mentionPicker = useMentionPicker({ draft: data.draft, cursorPos, candidates: data.candidates, isGroupChat: data.isGroupChat, textareaRef, onUpdateDraft: updateDraft });
  const handleSend = useCallback(() => (queueEdit.queueEditTarget ? queueEdit.saveQueueEdit() : actions.handleSend()), [queueEdit.queueEditTarget, queueEdit.saveQueueEdit, actions.handleSend]);
  const handleEscape = useCallback(() => { if (!queueEdit.queueEditTarget) return false; queueEdit.cancelQueueEdit(); return true; }, [queueEdit.queueEditTarget, queueEdit.cancelQueueEdit]);
  const handleKeyDown = useImeEnterKeyDown(mentionPicker.handleKeyDown, ime.composingRef, handleSend, handleEscape);
  const clearReplyTarget = useCallback(() => daemonStore.setReplyTarget(conversationId, threadId, null), [conversationId, threadId]);
  const dismissError = useCallback(() => actions.setSendError(null), [actions.setSendError]);

  return {
    textareaRef, draft: data.draft, replyTarget: data.replyTarget, runningTurns: data.runningTurns,
    lastDispatches: actions.showReceipts ? data.lastDispatches : EMPTY_DISPATCHES,
    detectedMentions, checklist, mentionPicker, deliveryMode, setDeliveryMode, imageAttachments,
    sending: actions.sending || queueEdit.queueEditBusy, sendError: actions.sendError, dismissError, abortingIds: actions.abortingIds,
    queueEditTarget: queueEdit.queueEditTarget, saveQueueEdit: queueEdit.saveQueueEdit,
    cancelQueueEdit: queueEdit.cancelQueueEdit, pullBackQueueEditToDraft: queueEdit.pullBackQueueEditToDraft,
    updateDraft, setCursorPos, clearReplyTarget, insertMentionTrigger, insertSlashTrigger,
    handleSend, handleSendWithMode: actions.handleSendWithMode,
    handleInterruptAndSend: actions.handleInterruptAndSend, handleAbortSession: actions.handleAbortSession,
    handleAbortAllRunning: actions.handleAbortAllRunning, handleKeyDown,
    handleCompositionStart: ime.handleCompositionStart, handleCompositionEnd: ime.handleCompositionEnd,
  };
}
