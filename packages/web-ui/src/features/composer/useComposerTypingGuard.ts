/**
 * Purpose: T3Code-aligned composer typing guard and ask-question submission capture helpers for ComposerBar & useComposerState.
 * Context: Protects mid-sentence chat drafts when an ask_question arrives while routing clean composer text directly into respondPermission.
 * Exports/Usage: Export resolveTypingGuardHoldOnTicketChange, shouldCaptureComposerSendForAsk, submitComposerAskAnswer, and useComposerTypingGuard.
 * Prerequisites: React 19, ../../i18n/index.ts, ../../store/daemonStore.ts, ../../types/index.ts, ../chat/resolvedAskRegistry.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { PermissionTicketRecord } from '../../types/index.ts';
import {
  clearAskStepSnapshot,
  getAskStepSnapshot,
  recordResolvedAskTicket,
} from '../chat/resolvedAskRegistry.ts';
import { buildComposerAskPermissionPayload } from './permissionFeedbackModel.ts';

export function resolveTypingGuardHoldOnTicketChange(params: {
  readonly prevRequestId: string | null;
  readonly nextRequestId: string | null;
  readonly prevHeldForRequestId: string | null;
  readonly draftText: string;
}): string | null {
  if (!params.nextRequestId) return null;
  if (params.draftText.trim().length === 0) return null;
  if (params.nextRequestId !== params.prevRequestId) return params.nextRequestId;
  return params.prevHeldForRequestId;
}

export function shouldCaptureComposerSendForAsk(params: {
  readonly askTicket: PermissionTicketRecord | null | undefined;
  readonly isNormalDraftHeld: boolean;
  readonly draftText: string;
  readonly hasNonTextPayload: boolean;
  readonly isEditMode: boolean;
}): boolean {
  if (!params.askTicket || params.askTicket.status !== 'pending') return false;
  if (params.isNormalDraftHeld || params.isEditMode || params.hasNonTextPayload) return false;
  return params.draftText.trim().length > 0;
}

export async function submitComposerAskAnswer(params: {
  readonly ticket: PermissionTicketRecord;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly answerText: string;
  readonly setCursorPos: (pos: number) => void;
  readonly setSendError: (err: string | null) => void;
  readonly respondPermission?: typeof daemonStore.respondPermission;
}): Promise<boolean> {
  const { ticket, conversationId, threadId, answerText, setCursorPos, setSendError } = params;
  const payload = buildComposerAskPermissionPayload(ticket, answerText, getAskStepSnapshot(ticket.requestId));
  const respond = params.respondPermission ?? ((id, input) => daemonStore.respondPermission(id, input));
  try {
    await respond(ticket.requestId, payload);
    recordResolvedAskTicket({
      requestId: ticket.requestId,
      conversationId,
      threadId,
      userHandled: true,
    });
    clearAskStepSnapshot(ticket.requestId);
    daemonStore.setDraft(conversationId, threadId, '');
    setCursorPos(0);
    setSendError(null);
    return true;
  } catch (err) {
    setSendError(err instanceof Error ? err.message : i18n.t('composer:askDock.submitError'));
    return false;
  }
}

export function useComposerTypingGuard(params: {
  readonly scopeKey: string;
  readonly draft: string;
  readonly pendingAskRequestId: string | null;
}) {
  const { scopeKey, draft, pendingAskRequestId } = params;
  const [heldForRequestId, setHeldForRequestId] = useState<string | null>(() =>
    pendingAskRequestId && draft.trim().length > 0 ? pendingAskRequestId : null,
  );
  const prevRef = useRef<{ scopeKey: string; requestId: string | null }>({
    scopeKey,
    requestId: pendingAskRequestId,
  });

  useEffect(() => {
    const scopeChanged = prevRef.current.scopeKey !== scopeKey;
    const prevRequestId = scopeChanged ? null : prevRef.current.requestId;
    const prevHeld = scopeChanged ? null : heldForRequestId;
    const nextHeld = resolveTypingGuardHoldOnTicketChange({
      prevRequestId,
      nextRequestId: pendingAskRequestId,
      prevHeldForRequestId: prevHeld,
      draftText: draft,
    });
    prevRef.current = { scopeKey, requestId: pendingAskRequestId };
    if (nextHeld !== heldForRequestId) setHeldForRequestId(nextHeld);
  }, [scopeKey, draft, pendingAskRequestId, heldForRequestId]);

  const isNormalDraftHeld = Boolean(
    pendingAskRequestId && heldForRequestId === pendingAskRequestId && draft.trim().length > 0,
  );
  const releaseHold = useCallback(() => setHeldForRequestId(null), []);
  return { isNormalDraftHeld, releaseHold };
}
