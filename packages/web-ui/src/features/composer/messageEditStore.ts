/**
 * Purpose: Per-scope external store coordinating user message edit-and-resend inside the main ComposerBar input.
 * Context: Stashes the active composer draft, loads message text, runs inclusive rewind + resend, and enforces queue mutex.
 * Exports/Usage: Export ActiveMessageEditTarget, hooks (useMessageEditTarget, useIsMessageEditTarget), and lifecycle actions.
 * Prerequisites: React 19 (useSyncExternalStore), ../../store/daemonStore.ts, ../chat/historyActionErrors.ts, ./composerFocusBus.ts.
 */
import { useSyncExternalStore } from 'react';
import { daemonStore, type SendMessageOptions } from '../../store/daemonStore.ts';
import type { CommitRewindActionOptions } from '../../store/daemonStoreHistoryActions.ts';
import { toScopeKey, type RewindCommitInput, type RewindCommitResult } from '../../types/index.ts';
import { extractHistoryActionErrorMessage, isSessionRunningError } from '../chat/historyActionErrors.ts';
import {
  cancelOtherComposerEditModes,
  registerComposerEditCanceler,
  requestComposerFocus,
  type ComposerDraftBridge,
} from './composerFocusBus.ts';

export interface ActiveMessageEditTarget {
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId: string;
  readonly originalText: string;
  readonly stashedDraft: string;
  readonly submitting: boolean;
  readonly sessionRunningConflict: boolean;
  readonly error: string | null;
}

export interface StartMessageEditInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId: string;
  readonly text: string;
}

export type MessageEditDraftBridge = ComposerDraftBridge;

export interface MessageEditSubmitDeps extends MessageEditDraftBridge {
  commitRewind: (
    conversationId: string,
    input: RewindCommitInput,
    options?: CommitRewindActionOptions,
  ) => Promise<RewindCommitResult>;
  sendMessage: (input: SendMessageOptions) => Promise<unknown>;
}

export interface SubmitMessageEditOptions {
  draftText: string;
  abortActive?: boolean;
  sendEditedMessage?: (content: string) => Promise<void>;
  store?: MessageEditSubmitDeps;
}

export type SubmitMessageEditOutcome =
  | { status: 'sent' }
  | { status: 'noop' }
  | { status: 'session_running'; message: string }
  | { status: 'error'; message: string };

const SESSION_RUNNING_MESSAGE = '当前仍有进行中的回复，可中止当前回复并从此处回退重发。';
const DEFAULT_SUBMIT_ERROR = '回退并重发失败';

const targetsByScope = new Map<string, ActiveMessageEditTarget>();
const storeListeners = new Set<() => void>();

function emitStoreChange(): void {
  for (const listener of storeListeners) listener();
}

function subscribeMessageEditStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function getMessageEditTarget(scopeKey: string): ActiveMessageEditTarget | null {
  return targetsByScope.get(scopeKey) ?? null;
}

export function useMessageEditTarget(scopeKey: string): ActiveMessageEditTarget | null {
  return useSyncExternalStore(
    subscribeMessageEditStore,
    () => getMessageEditTarget(scopeKey),
    () => null,
  );
}

export function useIsMessageEditTarget(scopeKey: string, messageId: string): boolean {
  return useSyncExternalStore(
    subscribeMessageEditStore,
    () => targetsByScope.get(scopeKey)?.messageId === messageId,
    () => false,
  );
}

export function startMessageEdit(
  input: StartMessageEditInput,
  store: MessageEditDraftBridge = daemonStore,
): ActiveMessageEditTarget {
  const scopeKey = toScopeKey(input.conversationId, input.threadId);
  cancelOtherComposerEditModes('message', scopeKey, store);
  const existing = targetsByScope.get(scopeKey) ?? null;
  const stashedDraft = existing
    ? existing.stashedDraft
    : (store.getState().draftsByScope[scopeKey] ?? '');

  const nextTarget: ActiveMessageEditTarget = {
    scopeKey,
    conversationId: input.conversationId,
    threadId: input.threadId,
    messageId: input.messageId,
    originalText: input.text,
    stashedDraft,
    submitting: false,
    sessionRunningConflict: false,
    error: null,
  };

  targetsByScope.set(scopeKey, nextTarget);
  store.setDraft(input.conversationId, input.threadId, input.text);
  emitStoreChange();
  requestComposerFocus(scopeKey);
  return nextTarget;
}

export function cancelMessageEdit(
  scopeKey: string,
  store: MessageEditDraftBridge = daemonStore,
): boolean {
  const existing = targetsByScope.get(scopeKey);
  if (!existing) return false;
  targetsByScope.delete(scopeKey);
  store.setDraft(existing.conversationId, existing.threadId, existing.stashedDraft);
  emitStoreChange();
  return true;
}

export function cancelMessageEditIfIdle(
  scopeKey: string,
  store: MessageEditDraftBridge = daemonStore,
): boolean {
  const existing = targetsByScope.get(scopeKey);
  if (!existing || existing.submitting) return false;
  return cancelMessageEdit(scopeKey, store);
}

export function clearMessageEdit(scopeKey: string): boolean {
  const deleted = targetsByScope.delete(scopeKey);
  if (deleted) emitStoreChange();
  return deleted;
}

export function reconcileMessageEditWithMessages(
  scopeKey: string,
  messages: ReadonlyArray<{ id: string }>,
): void {
  const existing = targetsByScope.get(scopeKey);
  if (!existing || existing.submitting) return;
  if (messages.some((message) => message.id === existing.messageId)) return;
  clearMessageEdit(scopeKey);
}

function applySubmitFailureState(
  scopeKey: string,
  target: ActiveMessageEditTarget,
  error: unknown,
): SubmitMessageEditOutcome {
  const sessionRunning = isSessionRunningError(error);
  const message = sessionRunning
    ? SESSION_RUNNING_MESSAGE
    : extractHistoryActionErrorMessage(error, DEFAULT_SUBMIT_ERROR);
  targetsByScope.set(scopeKey, {
    ...target,
    submitting: false,
    sessionRunningConflict: sessionRunning,
    error: message,
  });
  emitStoreChange();
  return sessionRunning ? { status: 'session_running', message } : { status: 'error', message };
}

export async function submitMessageEdit(
  scopeKey: string,
  options: SubmitMessageEditOptions,
): Promise<SubmitMessageEditOutcome> {
  const target = targetsByScope.get(scopeKey);
  const trimmed = options.draftText.trim();
  if (!target || target.submitting || trimmed.length === 0) return { status: 'noop' };

  const deps = options.store ?? daemonStore;
  const submittingTarget: ActiveMessageEditTarget = {
    ...target,
    submitting: true,
    sessionRunningConflict: false,
    error: null,
  };
  targetsByScope.set(scopeKey, submittingTarget);
  emitStoreChange();

  try {
    await deps.commitRewind(
      target.conversationId,
      {
        targetMessageId: target.messageId,
        includeTarget: true,
        restoreFiles: false,
        threadId: target.threadId,
        ...(options.abortActive ? { abortActive: true } : {}),
      },
      { refillDraft: false },
    );
    await (options.sendEditedMessage
      ? options.sendEditedMessage(trimmed)
      : deps.sendMessage({
          conversationId: target.conversationId,
          threadId: target.threadId,
          content: trimmed,
        }));
    targetsByScope.delete(scopeKey);
    deps.setDraft(target.conversationId, target.threadId, '');
    emitStoreChange();
    return { status: 'sent' };
  } catch (error) {
    return applySubmitFailureState(scopeKey, submittingTarget, error);
  }
}

export function resetMessageEditStore(): void {
  targetsByScope.clear();
  storeListeners.clear();
}

registerComposerEditCanceler('message', cancelMessageEdit);
