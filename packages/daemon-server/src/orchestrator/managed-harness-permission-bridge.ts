/**
 * Purpose: Bridges Broker-managed child harness permission requests and AskUserQuestion prompts to parent conversation tickets.
 * Context: Prevents non-bypass child harnesses from deadlocking on unanswered permission_requested events and fails fast on headless runs.
 * Exports/Usage: Export bridgeManagedPermissionEvent, cancelPendingManagedPermissionTickets, and findActiveManagedRunHandle.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, ../db/sqlite-store.ts.
 */
import {
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type PermissionResponseInput,
} from '@multiagent/agent-bridge/contracts';
import type { ManagedHarnessRunRecord, PermissionTicketRecord } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { isAskQuestionTicket } from './ask-answer-meta.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';

export interface ManagedPermissionBridgeDeps {
  readonly sqliteStore: DaemonSqliteStore;
  readonly emitStreamEvent: StreamEmitter;
}

export interface ActiveManagedHandleRef {
  readonly handle: HarnessSessionHandle;
}

function formatManagedPermissionSummary(run: ManagedHarnessRunRecord, rawSummary: string): string {
  const prefix = `[subagent:${run.role}]`;
  const trimmed = rawSummary.trim();
  if (!trimmed) return `${prefix} Permission requested`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix} ${trimmed}`;
}

function buildManagedPermissionTicket(
  run: ManagedHarnessRunRecord,
  event: Extract<NormalizedTurnEvent, { kind: 'permission_requested' }>,
): PermissionTicketRecord {
  return {
    requestId: event.requestId,
    daemonSessionId: run.daemonSessionId,
    conversationId: run.parentConversationId,
    threadId: run.parentThreadId,
    partnerId: run.parentPartnerId,
    toolName: event.toolName,
    summary: formatManagedPermissionSummary(run, event.summary),
    options: event.options,
    ...(event.questions?.length ? { questions: event.questions } : {}),
    status: 'pending',
    createdAt: event.timestamp,
  };
}

function handleManagedPermissionRequested(
  deps: ManagedPermissionBridgeDeps,
  run: ManagedHarnessRunRecord,
  handle: HarnessSessionHandle | undefined,
  event: Extract<NormalizedTurnEvent, { kind: 'permission_requested' }>,
): void {
  if (event.autoResolved) return;
  if (isAskQuestionTicket({ toolName: event.toolName, questions: event.questions })) {
    if (handle) {
      void handle
        .respondPermission({ requestId: event.requestId, cancelled: true, customText: BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE })
        .catch(() => undefined);
    }
    return;
  }
  const parentConversation = run.parentConversationId
    ? deps.sqliteStore.getConversation(run.parentConversationId)
    : undefined;
  if (!parentConversation) {
    // Headless/standalone managed runs have no parent conversation UI or FK target; fail-fast instead of stalling indefinitely.
    if (handle) {
      void handle.respondPermission({ requestId: event.requestId, cancelled: true }).catch(() => undefined);
    }
    return;
  }
  const ticket = buildManagedPermissionTicket(run, event);
  deps.sqliteStore.upsertPermissionTicket(ticket);
  deps.emitStreamEvent({
    conversationId: ticket.conversationId,
    threadId: ticket.threadId,
    timestamp: event.timestamp,
    payload: { type: 'permission_ticket', ticket },
  });
}

function handleManagedPermissionResolved(
  deps: ManagedPermissionBridgeDeps,
  run: ManagedHarnessRunRecord,
  event: Extract<NormalizedTurnEvent, { kind: 'permission_resolved' }>,
): void {
  const existing = deps.sqliteStore.getPermissionTicket(event.requestId);
  if (!existing || existing.status !== 'pending') return;
  const ticket = deps.sqliteStore.resolvePermissionTicket(event.requestId, {
    status: event.outcome,
    selectedOptionId: event.optionId,
    resolvedAt: event.timestamp,
  });
  deps.emitStreamEvent({
    conversationId: run.parentConversationId,
    threadId: run.parentThreadId,
    timestamp: event.timestamp,
    payload: { type: 'permission_ticket', ticket },
  });
}

export function bridgeManagedPermissionEvent(
  deps: ManagedPermissionBridgeDeps,
  run: ManagedHarnessRunRecord,
  handle: HarnessSessionHandle | undefined,
  event: NormalizedTurnEvent,
): boolean {
  if (event.kind === 'permission_requested') {
    handleManagedPermissionRequested(deps, run, handle, event);
    return true;
  }
  if (event.kind === 'permission_resolved') {
    handleManagedPermissionResolved(deps, run, event);
    return true;
  }
  return false;
}

export function cancelPendingManagedPermissionTickets(
  deps: ManagedPermissionBridgeDeps,
  run: ManagedHarnessRunRecord | undefined,
): void {
  if (!run?.parentConversationId || !run.daemonSessionId) return;
  const pending = deps.sqliteStore.listPendingPermissionTickets(run.parentConversationId);
  const nowIso = new Date().toISOString();
  for (const item of pending) {
    if (item.daemonSessionId !== run.daemonSessionId) continue;
    const resolved = deps.sqliteStore.resolvePermissionTicket(item.requestId, {
      status: 'cancelled',
      resolvedAt: nowIso,
    });
    deps.emitStreamEvent({
      conversationId: resolved.conversationId,
      threadId: resolved.threadId,
      timestamp: nowIso,
      payload: { type: 'permission_ticket', ticket: resolved },
    });
  }
}

export async function respondActiveManagedPermission(
  activeRuns: ReadonlyMap<string, ActiveManagedHandleRef>,
  daemonSessionId: string,
  payload: PermissionResponseInput,
): Promise<boolean> {
  for (const entry of activeRuns.values()) {
    if (entry.handle.sessionId !== daemonSessionId) continue;
    await entry.handle.respondPermission(payload);
    return true;
  }
  return false;
}
