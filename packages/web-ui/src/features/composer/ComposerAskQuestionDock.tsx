/**
 * Purpose: Composer-docked interactive choice card supporting live AskUserQuestion tickets and settled partner choices.
 * Context: Path A handles pending permission tickets via respondPermission; Path B extracts settled tool/markdown options via sendMessage.
 * Exports/Usage: Export ComposerAskQuestionDock and ComposerAskQuestionDockProps for ComposerBar.tsx.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../types/index.ts, ../chat/askQuestionTimeline.ts, ../chat/InteractiveAskQuestionCard.tsx.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  extractInteractiveQuestionFromSettledMessage,
  extractStructuredAskQuestionsFromTool,
  isAskQuestionTool,
  type StructuredAskQuestion,
} from '../chat/askQuestionTimeline.ts';
import {
  InteractiveAskQuestionCard,
  type InteractiveAskQuestionSubmitPayload,
} from '../chat/InteractiveAskQuestionCard.tsx';
import {
  clearAskStepSnapshot,
  hasResolvedAskTicketForTurn,
  preserveUnsentAskCustomText,
  recordAskTicketResponse,
  syncAskStepSnapshot,
} from '../chat/resolvedAskRegistry.ts';
import {
  isAskQuestionPermissionTicket,
  resolvePermissionTargetPartnerName,
  resolveScopePendingPermissions,
} from './permissionFeedbackModel.ts';

export interface ComposerAskQuestionDockProps {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly compact?: boolean;
}

const EMPTY_MESSAGES: readonly ChatMessageRecord[] = [];
const EMPTY_TURNS: Readonly<Record<string, ActivePartnerTurn>> = {};

function resolveTicketQuestions(ticket: PermissionTicketRecord): StructuredAskQuestion[] {
  const parsed = ticket.questions?.length
    ? extractStructuredAskQuestionsFromTool({ toolName: 'ask_question', input: { questions: ticket.questions } })
    : null;
  return parsed ?? [{ question: ticket.summary || ticket.toolName, options: [] }];
}

function resolvePartnerLabel(partnerId: string, partners: readonly RegisteredPartnerRecord[]): string {
  return partners.find((p) => p.partnerId === partnerId)?.name ?? partnerId;
}

export function hasResolvedAskTicketForLatestTurn(
  tickets: readonly PermissionTicketRecord[] | undefined,
  messages: readonly ChatMessageRecord[],
  latest: ChatMessageRecord,
  threadId: string | null,
  conversationId?: string,
): boolean {
  if (latest.meta?.askQuestionResolved === true) return true;
  const resolvedIds = Array.isArray(latest.meta?.resolvedAskRequestIds)
    ? latest.meta.resolvedAskRequestIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (resolvedIds.length > 0) return true;
  const latestMs = Date.parse(latest.createdAt);
  let prevUserMs = -Infinity;
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    if (messages[i]?.senderKind === 'user') { prevUserMs = Date.parse(messages[i]!.createdAt); break; }
  }
  const convId = conversationId ?? latest.conversationId;
  const maxMs = Number.isFinite(latestMs) ? latestMs + 5_000 : undefined;
  if (convId && hasResolvedAskTicketForTurn({ conversationId: convId, threadId, minCreatedMs: prevUserMs, maxCreatedMs: maxMs, requestIds: resolvedIds })) return true;
  if (!tickets || tickets.length === 0) return false;
  return tickets.some((t) => {
    if (t.status === 'pending' || (t.threadId ?? null) !== threadId || !isAskQuestionPermissionTicket(t)) return false;
    const createdMs = Date.parse(t.createdAt);
    if (!Number.isFinite(createdMs) || (Number.isFinite(prevUserMs) && createdMs < prevUserMs)) return false;
    return !Number.isFinite(latestMs) || createdMs <= latestMs + 5_000;
  });
}

function PermissionAskDock({
  conversationId, threadId, ticket, partnerName, compact,
}: {
  conversationId: string; threadId: string | null; ticket: PermissionTicketRecord; partnerName: string; compact: boolean;
}) {
  const { t } = useTranslation('composer');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const resolvedRef = useRef(false);
  const customTextsRef = useRef<Record<number, string>>({});
  useEffect(() => {
    setSubmitting(false); setErrorMsg(null); resolvedRef.current = false; customTextsRef.current = {};
    return () => {
      clearAskStepSnapshot(ticket.requestId);
      if (resolvedRef.current) return;
      const st = daemonStore.getState();
      const stillPending = (st.permissionsByConv[conversationId] ?? []).some((p) => p.requestId === ticket.requestId && p.status === 'pending');
      preserveUnsentAskCustomText({
        requestId: ticket.requestId, conversationId, threadId, customTexts: customTextsRef.current,
        currentDraft: st.draftsByScope[toScopeKey(conversationId, threadId)] ?? '', stillPending,
        setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
      });
    };
  }, [ticket.requestId, conversationId, threadId]);

  const handleSubmit = async (res: InteractiveAskQuestionSubmitPayload) => {
    setSubmitting(true); setErrorMsg(null);
    try {
      const payload = { optionId: 'allow', answers: res.answers, ...(res.customText ? { customText: res.customText } : {}) };
      await daemonStore.respondPermission(ticket.requestId, payload);
      resolvedRef.current = true;
      recordAskTicketResponse(ticket, payload, threadId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('askDock.submitError')); setSubmitting(false);
    }
  };
  const handleSkip = async () => {
    setSubmitting(true); setErrorMsg(null);
    try {
      await daemonStore.respondPermission(ticket.requestId, { cancelled: true });
      resolvedRef.current = true;
      recordAskTicketResponse(ticket, { cancelled: true }, threadId);
    } catch (err) { setErrorMsg(err instanceof Error ? err.message : t('askDock.skipError')); setSubmitting(false); }
  };
  return (
    <InteractiveAskQuestionCard
      questions={resolveTicketQuestions(ticket)} resetKey={ticket.requestId} mode="permission" variant="docked" compact={compact}
      partnerName={partnerName} submitting={submitting} errorMsg={errorMsg}
      onStepStateChange={(snap) => { customTextsRef.current = { ...snap.customTexts }; syncAskStepSnapshot(ticket.requestId, snap); }}
      onSubmit={handleSubmit} onSkip={handleSkip}
    />
  );
}

export function formatSettledAskFillDraft(text: string, isGroupChat: boolean, senderId?: string | null): string {
  return isGroupChat && senderId && !text.startsWith(`@${senderId}`) ? `@${senderId} ${text}` : text;
}

function SettledAskDock({
  conversationId, threadId, message, questions, partnerName, isGroupChat, compact, onDismiss,
}: {
  conversationId: string; threadId: string | null; message: ChatMessageRecord;
  questions: readonly StructuredAskQuestion[]; partnerName: string; isGroupChat: boolean;
  compact: boolean; onDismiss: (id: string) => void;
}) {
  const { t } = useTranslation('composer');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  useEffect(() => { setSubmitting(false); setErrorMsg(null); }, [message.id]);

  const handleSubmit = async (res: InteractiveAskQuestionSubmitPayload) => {
    setSubmitting(true); setErrorMsg(null);
    try {
      await daemonStore.sendMessage({
        conversationId, threadId, content: res.formattedText,
        ...(isGroupChat && message.senderId ? { mentions: [message.senderId] } : {}),
      });
      onDismiss(message.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('askDock.sendError')); setSubmitting(false);
    }
  };
  return (
    <InteractiveAskQuestionCard
      questions={questions} mode="settled" variant="docked" compact={compact}
      partnerName={partnerName} submitting={submitting} errorMsg={errorMsg}
      onSubmit={handleSubmit} onSkip={() => onDismiss(message.id)}
      onFillDraft={(text) => {
        daemonStore.setDraft(conversationId, threadId, formatSettledAskFillDraft(text, isGroupChat, message.senderId));
        onDismiss(message.id);
      }}
    />
  );
}

export function ComposerAskQuestionDock({
  conversationId,
  threadId = null,
  compact = false,
}: ComposerAskQuestionDockProps) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey]) ?? EMPTY_MESSAGES;
  const turnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]) ?? EMPTY_TURNS;
  const partners = useDaemonStore((s) => s.partners);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId));
  const [dismissedMsgIds, setDismissedMsgIds] = useState<Record<string, true>>({});

  const pendingTicket = useMemo(() => {
    const pending = resolveScopePendingPermissions(permissionsByConv, conversationId, threadId);
    return pending.find(isAskQuestionPermissionTicket) ?? null;
  }, [permissionsByConv, conversationId, threadId]);

  const hasRunningTurn = useMemo(() => Object.values(turnsMap).some((t) => t.status === 'running'), [turnsMap]);
  const settledMatch = useMemo(() => {
    if (pendingTicket || hasRunningTurn || messages.length === 0) return null;
    const latest = messages[messages.length - 1];
    if (!latest || latest.senderKind !== 'partner' || dismissedMsgIds[latest.id]) return null;
    if (hasResolvedAskTicketForLatestTurn(permissionsByConv[conversationId], messages, latest, threadId, conversationId)) return null;
    const questions = extractInteractiveQuestionFromSettledMessage(latest);
    return questions?.length ? { message: latest, questions } : null;
  }, [pendingTicket, hasRunningTurn, messages, dismissedMsgIds, permissionsByConv, conversationId, threadId]);

  if (pendingTicket) {
    return <PermissionAskDock conversationId={conversationId} threadId={threadId ?? null} ticket={pendingTicket} partnerName={resolvePermissionTargetPartnerName(pendingTicket, partners)} compact={compact} />;
  }
  if (!settledMatch) return null;
  return (
    <SettledAskDock
      conversationId={conversationId}
      threadId={threadId ?? null}
      message={settledMatch.message}
      questions={settledMatch.questions}
      partnerName={resolvePartnerLabel(settledMatch.message.senderId, partners)}
      isGroupChat={isTrueMultiMemberGroupChat(conversation)}
      compact={compact}
      onDismiss={(id) => setDismissedMsgIds((prev) => ({ ...prev, [id]: true }))}
    />
  );
}
