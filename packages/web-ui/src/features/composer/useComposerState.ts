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
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore, useDaemonStoreShallow } from '../../store/daemonStore.ts';
import { submitPendingOutbound } from '../../store/pendingOutboundStore.ts';
import { isSelectablePartner } from '../partners/partnerVisibility.ts';
import { extractFederatedMentionsFromText, mergeFederatedMentionCandidates } from '../federation/federatedMentionHelpers.ts';
import { useFederationIdentity, useFederationRoom } from '../federation/federationStore.ts';
import { submitSideQuestion } from '../workspace-hub/btwStore.ts';
import {
  clearDiffReviewComments,
  formatDiffReviewCommentsForPrompt,
  useDiffReviewComments,
  type DiffReviewComment,
} from '../workspace-hub/diffReviewStore.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ImageAttachment,
  MessageDeliveryMode,
  MessageDispatchResult,
} from '../../types/index.ts';
import {
  buildDraftScopeKey,
  buildLiveChecklistState,
  buildQuotedContent,
  insertTriggerTokenAtCursor,
  parseBtwSlashSubmission,
  type MentionCandidate,
} from './composerModel.ts';
import { extractRequestedSkillsFromText, mergeAvailableComposerSkills } from './composerSkills.ts';
import type { ComposerEditorElement, ComposerEditorHandle } from './composerEditorHandle.ts';
import { shouldSubmitComposerOnEnter } from './mobileEnterPolicy.ts';
import {
  useComposerEditModeHandlers,
  useComposerFocusSubscription,
  useComposerMessageEditActions,
  useComposerQueueEditActions,
} from './useComposerEditActions.ts';
import {
  buildPermissionDeclineFeedbackText,
  resolvePermissionTargetPartnerName,
  resolveScopePendingAskTicket,
  resolveScopePendingPermissions,
  resolveScopePendingStandardPermissions,
} from './permissionFeedbackModel.ts';
import {
  shouldCaptureComposerSendForAsk,
  submitComposerAskAnswer,
  useComposerTypingGuard,
} from './useComposerTypingGuard.ts';
import { useImageAttachments } from './useImageAttachments.ts';
import { useMentionPicker } from './useMentionPicker.ts';

export { useMentionPicker };

const EMPTY_MESSAGES: readonly ChatMessageRecord[] = [];
const EMPTY_TURNS: readonly ActivePartnerTurn[] = [];
const EMPTY_DISPATCHES: readonly MessageDispatchResult[] = [];
const EMPTY_PERMS_BY_CONV: Record<string, readonly never[]> = {};

export function useAutoResizeTextarea(
  textareaRef: RefObject<ComposerEditorElement | null>,
  value: string,
  maxHeight: number,
): void {
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !('style' in el)) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [textareaRef, value, maxHeight]);
}

export function useImeComposition(draftLength: number, setCursorPos: (pos: number) => void) {
  const composingRef = useRef(false);
  const handleCompositionStart = useCallback((_e: CompositionEvent<HTMLElement>) => {
    composingRef.current = true;
  }, []);
  const handleCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLElement>) => {
      composingRef.current = false;
      const target = e.currentTarget as { selectionStart?: number | null };
      setCursorPos(target.selectionStart ?? draftLength);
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

function useFederatedMentionData(
  conversationId: string,
  selectableMembers: readonly { partnerId: string; role: string; harness: string }[],
  byId: Map<string, { name?: string }>,
  memberPartnerIds: readonly string[],
) {
  const { roomState } = useFederationRoom(conversationId);
  const { identity } = useFederationIdentity();
  const candidates = useMemo<MentionCandidate[]>(() => {
    const local = selectableMembers.map((m) => ({
      id: m.partnerId,
      label: byId.get(m.partnerId)?.name ?? m.partnerId,
      subtitle: m.role === 'lead' ? `Lead · ${m.harness}` : m.harness,
    }));
    return mergeFederatedMentionCandidates(local, roomState, identity?.nodeId, identity?.nodeAlias);
  }, [selectableMembers, byId, roomState, identity?.nodeId, identity?.nodeAlias]);
  const mentionTargetIds = useMemo(
    () => Array.from(new Set([...memberPartnerIds, ...candidates.map((c) => c.id)])),
    [memberPartnerIds, candidates],
  );
  return { candidates, mentionTargetIds };
}

function useComposerData(conversationId: string, threadId: string | null) {
  const scopeKey = buildDraftScopeKey(conversationId, threadId);
  const draft = useDaemonStore((s) => s.draftsByScope[scopeKey] ?? '');
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey]) ?? EMPTY_MESSAGES;
  const replyTarget = useDaemonStore((s) => s.replyTargetByScope[scopeKey] ?? null);
  const turnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const lastDispatches = useDaemonStore((s) => s.lastDispatchesByScope[scopeKey]) ?? EMPTY_DISPATCHES;
  const convMeta = useDaemonStoreShallow((s) => {
    const c = s.conversations.find((item) => item.id === conversationId);
    return c ? { kind: c.kind, members: c.members } : null;
  });
  const partners = useDaemonStore((s) => s.partners);
  const convPermissions = useDaemonStore((s) => s.permissionsByConv[conversationId]);
  const scopedPerms = useMemo(() => (convPermissions ? { [conversationId]: convPermissions } : EMPTY_PERMS_BY_CONV), [conversationId, convPermissions]);
  const discoveredSkills = useDaemonStore((s) => s.discoveredSkills);
  const capabilitySkills = useDaemonStore((s) => s.capabilities.skills);
  const diffComments = useDiffReviewComments(threadId === null ? conversationId : null);
  const turns = useMemo(() => (turnsMap ? Object.values(turnsMap) : EMPTY_TURNS), [turnsMap]);
  const runningTurns = useMemo(() => turns.filter((t) => t.status === 'running'), [turns]);
  const byId = useMemo(() => new Map(partners.map((p) => [p.partnerId, p])), [partners]);
  const selectableMembers = useMemo(
    () => (convMeta ? convMeta.members.filter((m) => { const reg = byId.get(m.partnerId); return reg ? isSelectablePartner(reg) : true; }) : []),
    [convMeta, byId],
  );
  const memberPartnerIds = useMemo(() => selectableMembers.map((m) => m.partnerId), [selectableMembers]);
  const availableSkills = useMemo(() => mergeAvailableComposerSkills(discoveredSkills, capabilitySkills), [discoveredSkills, capabilitySkills]);
  const availableSkillIds = useMemo(() => availableSkills.map((s) => s.id), [availableSkills]);
  const { candidates, mentionTargetIds } = useFederatedMentionData(conversationId, selectableMembers, byId, memberPartnerIds);
  const activePendingPermission = useMemo(() => resolveScopePendingPermissions(scopedPerms, conversationId, threadId)[0] ?? null, [scopedPerms, conversationId, threadId]);
  const activePendingPermissionPartnerName = useMemo(() => resolvePermissionTargetPartnerName(activePendingPermission, partners), [activePendingPermission, partners]);
  const activePendingStandardPermission = useMemo(() => resolveScopePendingStandardPermissions(scopedPerms, conversationId, threadId)[0] ?? null, [scopedPerms, conversationId, threadId]);
  const activePendingStandardPermissionPartnerName = useMemo(() => resolvePermissionTargetPartnerName(activePendingStandardPermission, partners), [activePendingStandardPermission, partners]);
  const activePendingAskTicket = useMemo(() => resolveScopePendingAskTicket(scopedPerms, conversationId, threadId), [scopedPerms, conversationId, threadId]);
  const activePendingAskPartnerName = useMemo(() => resolvePermissionTargetPartnerName(activePendingAskTicket, partners), [activePendingAskTicket, partners]);
  return {
    draft, messages, replyTarget, turns, runningTurns, lastDispatches, isGroupChat: convMeta?.kind === 'group',
    memberPartnerIds: mentionTargetIds, availableSkills, availableSkillIds, candidates, diffComments,
    activePendingPermission, activePendingPermissionPartnerName,
    activePendingStandardPermission, activePendingStandardPermissionPartnerName,
    activePendingAskTicket, activePendingAskPartnerName,
  };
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
      setSendError(err instanceof Error ? err.message : i18n.t('composer:runningBar.abortError'));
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

function createClientMsgId(): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `cmsg_${uuid}`;
}

function composeOutgoingDraft(draft: string, diffComments: readonly DiffReviewComment[]): string {
  if (diffComments.length === 0) return draft;
  const trimmed = draft.trim();
  const reviewBlock = formatDiffReviewCommentsForPrompt(diffComments);
  return trimmed ? `${trimmed}\n\n${reviewBlock}` : `${i18n.t('composer:diffStrip.promptLeadIn')}\n\n${reviewBlock}`;
}

function buildSendMessagePayload(
  conversationId: string,
  threadId: string | null,
  effectiveDraft: string,
  data: ReturnType<typeof useComposerData>,
  deliveryMode: MessageDeliveryMode,
  attachments: readonly ImageAttachment[],
  clientMsgId: string,
) {
  const requestedSkills = extractRequestedSkillsFromText(effectiveDraft, data.availableSkillIds);
  return {
    conversationId,
    threadId,
    clientMsgId,
    content: buildQuotedContent(effectiveDraft, data.replyTarget),
    mentions: extractFederatedMentionsFromText(effectiveDraft, data.memberPartnerIds),
    ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
    deliveryMode,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function resolveOutgoingDraftAndPermission(
  data: ReturnType<typeof useComposerData>,
  declinePermissionOnSend: boolean,
) {
  const baseDraft = composeOutgoingDraft(data.draft, data.diffComments);
  const ticket = data.activePendingStandardPermission;
  const shouldDecline = Boolean(ticket && declinePermissionOnSend && baseDraft.trim().length > 0);
  const effectiveDraft = shouldDecline && ticket
    ? buildPermissionDeclineFeedbackText({
        draftText: baseDraft,
        isGroupChat: data.isGroupChat,
        targetPartnerId: ticket.partnerId,
      })
    : baseDraft;
  return { effectiveDraft, ticketToDecline: shouldDecline ? ticket : null };
}

function useComposerSend(params: {
  conversationId: string; threadId: string | null; data: ReturnType<typeof useComposerData>;
  isNormalDraftHeld: boolean; attachments: readonly ImageAttachment[]; clearAttachments: () => void;
  deliveryMode: MessageDeliveryMode; setDeliveryMode: (mode: MessageDeliveryMode) => void; setCursorPos: (pos: number) => void;
}) {
  const { conversationId, threadId, data, isNormalDraftHeld, attachments, clearAttachments, deliveryMode, setDeliveryMode, setCursorPos } = params;
  const [sendError, setSendError] = useState<string | null>(null);
  const [showReceipts, setShowReceipts] = useState(false);
  const [declinePermissionOnSend, setDeclinePermissionOnSend] = useState(true);
  const activePermissionId = data.activePendingStandardPermission?.requestId ?? null;
  useEffect(() => { setDeclinePermissionOnSend(true); }, [activePermissionId]);
  const abort = useComposerAbort(data.runningTurns, setSendError);

  const executeSend = useCallback((modeOverride?: MessageDeliveryMode, forceQueue = false) => dispatchComposedSend({
    conversationId, threadId, data, isNormalDraftHeld, declinePermissionOnSend, attachments, clearAttachments, deliveryMode,
    modeOverride, forceQueue, setCursorPos, setSendError, setShowReceipts,
  }), [conversationId, threadId, data, isNormalDraftHeld, declinePermissionOnSend, attachments, clearAttachments, deliveryMode, setCursorPos]);

  const handleSend = useCallback(() => executeSend(), [executeSend]);
  const handleSendWithMode = useCallback(async (mode: MessageDeliveryMode) => {
    if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
    setDeliveryMode(mode);
    if (data.draft.trim().length > 0 || data.diffComments.length > 0 || attachments.length > 0) await executeSend(mode);
  }, [setDeliveryMode, data.draft, data.diffComments.length, attachments.length, executeSend, conversationId, threadId, setCursorPos]);
  const handleInterruptAndSend = useCallback(async () => {
    if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
    if (!buildQuotedContent(composeOutgoingDraft(data.draft, data.diffComments), data.replyTarget) && attachments.length === 0) return;
    await abort.handleAbortAllRunning();
    await executeSend('queue', true);
  }, [data.draft, data.diffComments, data.replyTarget, attachments.length, abort.handleAbortAllRunning, executeSend, conversationId, threadId, setCursorPos]);

  return {
    sendError, setSendError, showReceipts, setShowReceipts, declinePermissionOnSend, setDeclinePermissionOnSend,
    ...abort, handleSend, handleSendWithMode, handleInterruptAndSend,
  };
}

type DispatchSendParams = {
  conversationId: string; threadId: string | null; data: ReturnType<typeof useComposerData>;
  isNormalDraftHeld: boolean; declinePermissionOnSend: boolean; attachments: readonly ImageAttachment[];
  clearAttachments: () => void; deliveryMode: MessageDeliveryMode; modeOverride?: MessageDeliveryMode;
  forceQueue?: boolean; setCursorPos: (pos: number) => void; setSendError: (err: string | null) => void;
  setShowReceipts: (show: boolean) => void;
};

async function dispatchComposedSend(params: DispatchSendParams): Promise<void> {
  const { conversationId, threadId, data, isNormalDraftHeld, declinePermissionOnSend, attachments, clearAttachments, deliveryMode, modeOverride, forceQueue, setCursorPos, setSendError, setShowReceipts } = params;
  if (tryDispatchBtwSlash(data.draft, conversationId, threadId, setCursorPos, setSendError)) return;
  const diffCommentsSnapshot = data.diffComments;
  if (shouldCaptureComposerSendForAsk({
    askTicket: data.activePendingAskTicket,
    isNormalDraftHeld,
    draftText: data.draft,
    hasNonTextPayload: attachments.length > 0 || diffCommentsSnapshot.length > 0 || Boolean(data.replyTarget),
    isEditMode: false,
  }) && data.activePendingAskTicket) {
    await submitComposerAskAnswer({
      ticket: data.activePendingAskTicket, conversationId, threadId, answerText: data.draft, setCursorPos, setSendError,
    });
    return;
  }
  const { effectiveDraft, ticketToDecline } = resolveOutgoingDraftAndPermission(data, declinePermissionOnSend);
  const quotedContent = buildQuotedContent(effectiveDraft, data.replyTarget);
  if (!quotedContent && attachments.length === 0) return;
  if (ticketToDecline) {
    try { await daemonStore.respondPermission(ticketToDecline.requestId, { cancelled: true }); }
    catch (err) { setSendError(err instanceof Error ? err.message : i18n.t('composer:permissionFeedback.declineError')); return; }
  }
  const effectiveMode: MessageDeliveryMode = forceQueue || data.runningTurns.length === 0 ? 'queue' : (modeOverride ?? deliveryMode);
  await commitOutgoingMessage({
    conversationId, threadId, data, effectiveDraft, quotedContent, diffCommentsSnapshot,
    effectiveMode, attachments, clearAttachments, setCursorPos, setSendError, setShowReceipts,
  });
}

async function commitOutgoingMessage(
  params: Omit<DispatchSendParams, 'isNormalDraftHeld' | 'declinePermissionOnSend' | 'deliveryMode' | 'modeOverride' | 'forceQueue'> & {
    effectiveDraft: string; quotedContent: string; diffCommentsSnapshot: readonly DiffReviewComment[]; effectiveMode: MessageDeliveryMode;
  },
): Promise<void> {
  const {
    conversationId, threadId, data, effectiveDraft, quotedContent, diffCommentsSnapshot,
    effectiveMode, attachments, clearAttachments, setCursorPos, setSendError, setShowReceipts,
  } = params;
  const rawDraft = data.draft;
  const clientMsgId = createClientMsgId();
  const payload = buildSendMessagePayload(conversationId, threadId, effectiveDraft, data, effectiveMode, attachments, clientMsgId);
  daemonStore.setDraft(conversationId, threadId, '');
  daemonStore.setReplyTarget(conversationId, threadId, null);
  clearAttachments();
  setCursorPos(0);
  setSendError(null);
  const settled = await submitPendingOutbound(
    { clientMsgId, conversationId, threadId, displayText: rawDraft.trim() || quotedContent.trim(), rawDraft, payload, attachmentCount: attachments.length },
    (p) => daemonStore.sendMessage(p),
  );
  if (settled) {
    if (diffCommentsSnapshot.length > 0) clearDiffReviewComments(conversationId);
    setShowReceipts(true);
  }
}

export function useImeEnterKeyDown(
  mentionKeyDown: (event: KeyboardEvent<HTMLElement>) => boolean,
  composingRef: RefObject<boolean>,
  onSubmit: () => Promise<void>,
  onEscape?: () => boolean,
) {
  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (mentionKeyDown(event)) return;
      if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
      if (event.key === 'Escape' && onEscape?.()) {
        event.preventDefault();
        return;
      }
      if (shouldSubmitComposerOnEnter(event, composingRef.current)) {
        event.preventDefault();
        void onSubmit();
      }
    },
    [mentionKeyDown, composingRef, onSubmit, onEscape],
  );
}

export function useTriggerInserter(
  draft: string,
  cursorPos: number,
  textareaRef: RefObject<ComposerEditorElement | null>,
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
  const textareaRef = useRef<ComposerEditorHandle | null>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [deliveryMode, setDeliveryMode] = useState<MessageDeliveryMode>('queue');
  const ime = useImeComposition(data.draft.length, setCursorPos);
  const imageAttachments = useImageAttachments(scopeKey);
  useAutoResizeTextarea(textareaRef, data.draft, compact ? 120 : 168);
  useComposerFocusSubscription(scopeKey, textareaRef, setCursorPos);
  const checklist = useChecklistController(data.turns, data.lastDispatches);
  const detectedMentions = useMemo(() => extractFederatedMentionsFromText(data.draft, data.memberPartnerIds), [data.draft, data.memberPartnerIds]);
  const typingGuard = useComposerTypingGuard({ scopeKey, draft: data.draft, pendingAskRequestId: data.activePendingAskTicket?.requestId ?? null });
  const actions = useComposerSend({ conversationId, threadId, data, isNormalDraftHeld: typingGuard.isNormalDraftHeld, attachments: imageAttachments.attachments, clearAttachments: imageAttachments.clearAttachments, deliveryMode, setDeliveryMode, setCursorPos });
  const queueEdit = useComposerQueueEditActions({ scopeKey, draft: data.draft, setCursorPos, setSendError: actions.setSendError });
  const messageEdit = useComposerMessageEditActions({
    scopeKey, conversationId, threadId, draftText: data.draft, messages: data.messages,
    memberPartnerIds: data.memberPartnerIds, availableSkillIds: data.availableSkillIds, attachments: imageAttachments.attachments,
    clearAttachments: imageAttachments.clearAttachments, setCursorPos, setSendError: actions.setSendError, setShowReceipts: actions.setShowReceipts,
  });
  const updateDraft = useCallback((nextText: string, nextCursorPos?: number) => {
    actions.setSendError(null);
    actions.setShowReceipts(false);
    daemonStore.setDraft(conversationId, threadId, nextText);
    if (nextCursorPos !== undefined) setCursorPos(nextCursorPos);
  }, [conversationId, threadId, actions.setSendError, actions.setShowReceipts]);
  const { insertMentionTrigger, insertSlashTrigger } = useTriggerInserter(data.draft, cursorPos, textareaRef, updateDraft);
  const mentionPicker = useMentionPicker({ draft: data.draft, cursorPos, candidates: data.candidates, isGroupChat: data.isGroupChat, textareaRef, onUpdateDraft: updateDraft });
  const { handleSend, handleEscape } = useComposerEditModeHandlers({ queueEdit, messageEdit, fallbackSend: actions.handleSend });
  const handleKeyDown = useImeEnterKeyDown(mentionPicker.handleKeyDown, ime.composingRef, handleSend, handleEscape);

  const clearReplyTarget = useCallback(() => daemonStore.setReplyTarget(conversationId, threadId, null), [conversationId, threadId]);
  const dismissError = useCallback(() => actions.setSendError(null), [actions.setSendError]);
  return {
    textareaRef, draft: data.draft, cursorPos, replyTarget: data.replyTarget, runningTurns: data.runningTurns,
    diffCommentCount: data.diffComments.length, activePendingPermission: data.activePendingPermission, activePendingPermissionPartnerName: data.activePendingPermissionPartnerName,
    activePendingStandardPermission: data.activePendingStandardPermission, activePendingStandardPermissionPartnerName: data.activePendingStandardPermissionPartnerName,
    activePendingAskTicket: data.activePendingAskTicket, activePendingAskPartnerName: data.activePendingAskPartnerName,
    isAskDraftHeld: typingGuard.isNormalDraftHeld, releaseAskDraftHold: typingGuard.releaseHold, askCaptureActive: Boolean(data.activePendingAskTicket && !typingGuard.isNormalDraftHeld),
    declinePermissionOnSend: actions.declinePermissionOnSend, setDeclinePermissionOnSend: actions.setDeclinePermissionOnSend, lastDispatches: actions.showReceipts ? data.lastDispatches : EMPTY_DISPATCHES,
    detectedMentions, checklist, mentionPicker, availableSkills: data.availableSkills, mentionCandidates: data.candidates, deliveryMode, setDeliveryMode, imageAttachments,
    sending: queueEdit.queueEditBusy || Boolean(messageEdit.messageEditTarget?.submitting), sendError: actions.sendError, dismissError, abortingIds: actions.abortingIds,
    queueEditTarget: queueEdit.queueEditTarget, saveQueueEdit: queueEdit.saveQueueEdit, cancelQueueEdit: queueEdit.cancelQueueEdit, pullBackQueueEditToDraft: queueEdit.pullBackQueueEditToDraft,
    messageEditTarget: messageEdit.messageEditTarget, cancelMessageEdit: messageEdit.cancelMessageEdit, submitMessageEdit: messageEdit.submitMessageEdit, abortAndResendMessageEdit: messageEdit.abortAndResendMessageEdit,
    updateDraft, setCursorPos, clearReplyTarget, insertMentionTrigger, insertSlashTrigger, handleSend, handleSendWithMode: actions.handleSendWithMode, handleInterruptAndSend: actions.handleInterruptAndSend,
    handleAbortSession: actions.handleAbortSession, handleAbortAllRunning: actions.handleAbortAllRunning, handleKeyDown, handleCompositionStart: ime.handleCompositionStart, handleCompositionEnd: ime.handleCompositionEnd,
  };
}
