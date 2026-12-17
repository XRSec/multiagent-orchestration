/**
 * Purpose: Pure running-task guard selectors and trash-interception helpers for active conversations.
 * Context: Prevents accidental interruption of running turns or managed child harnesses without confirmation; zero .tsx imports for Node unit tests.
 * Exports/Usage: Export RunningConversationGuardState, countRunningTasksForConversation, buildTrashRunningWarningText, evaluateTrashInterception, dispatchGuardedTrashRequest.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ConversationRecord } from '../../types/index.ts';

export interface GuardTurnEntry {
  readonly conversationId: string;
  readonly status?: string;
}

export type GuardScopeTurnValue =
  | GuardTurnEntry
  | Readonly<Record<string, GuardTurnEntry>>;

export interface RunningConversationGuardState {
  readonly activeTurnsByScope: Readonly<Record<string, GuardScopeTurnValue>>;
  readonly managedHarnessesByConv?: Readonly<Record<string, readonly { readonly status?: string }[]>>;
}

export interface PendingTrashTarget {
  readonly conversation: ConversationRecord;
  readonly runningCount: number;
}

export interface TrashInterceptionDecision {
  readonly intercepted: boolean;
  readonly runningCount: number;
}

export interface RequestGuardedTrashParams {
  readonly state: RunningConversationGuardState;
  readonly conversation: ConversationRecord;
  readonly onRequireConfirm: (pending: PendingTrashTarget) => void;
  readonly onTrashImmediate: (conversation: ConversationRecord) => Promise<unknown> | void;
}

function isFlatGuardTurn(entry: GuardScopeTurnValue): entry is GuardTurnEntry {
  return typeof (entry as { conversationId?: unknown }).conversationId === 'string';
}

function isRunningTurnForConversation(turn: GuardTurnEntry | undefined, conversationId: string): boolean {
  return Boolean(turn && turn.conversationId === conversationId && turn.status === 'running');
}

function countMatchingScopeEntry(entry: GuardScopeTurnValue | undefined, conversationId: string): number {
  if (!entry || typeof entry !== 'object') return 0;
  if (isFlatGuardTurn(entry)) return isRunningTurnForConversation(entry, conversationId) ? 1 : 0;
  let count = 0;
  for (const turn of Object.values(entry)) {
    if (isRunningTurnForConversation(turn, conversationId)) count += 1;
  }
  return count;
}

export function countRunningTasksForConversation(
  state: RunningConversationGuardState,
  conversationId: string,
): number {
  if (!conversationId) return 0;
  let runningCount = 0;
  for (const scopeEntry of Object.values(state.activeTurnsByScope)) {
    runningCount += countMatchingScopeEntry(scopeEntry, conversationId);
  }
  const managedRuns = state.managedHarnessesByConv?.[conversationId] ?? [];
  for (const run of managedRuns) {
    if (run && run.status === 'running') runningCount += 1;
  }
  return runningCount;
}

export function buildTrashRunningWarningText(runningCount: number): string {
  return i18n.t('chat:guard.trashRunningWarning', { count: runningCount });
}

export function evaluateTrashInterception(
  state: RunningConversationGuardState,
  conversationId: string,
): TrashInterceptionDecision {
  const runningCount = countRunningTasksForConversation(state, conversationId);
  return { intercepted: runningCount > 0, runningCount };
}

export function dispatchGuardedTrashRequest(params: RequestGuardedTrashParams): TrashInterceptionDecision {
  const decision = evaluateTrashInterception(params.state, params.conversation.id);
  if (decision.intercepted) {
    params.onRequireConfirm({ conversation: params.conversation, runningCount: decision.runningCount });
  } else {
    void params.onTrashImmediate(params.conversation);
  }
  return decision;
}
