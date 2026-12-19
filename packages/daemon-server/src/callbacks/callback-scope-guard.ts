/**
 * Purpose: Pure scoped callback readiness evaluators for Track T177 (affairKey and waveId gates).
 * Context: Prevents premature claim/firing of scoped callbacks until their target affair is done/dropped and/or wave has 0 active jobs.
 * Exports/Usage: Export ACTIVE_DISPATCH_JOB_STATUSES, BOARD_SETTLEMENT_EVENTS, normalizeScopeAffairKey, isScopedCallbackReady, collectPendingConversationThreadIds.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../blackboard/workflow-types.ts, ../contracts.ts.
 */
import type { GroupAffairsSnapshot } from '../blackboard/workflow-types.ts';
import type { ChatMessageRecord, DaemonStreamEnvelope, DispatchJobsSnapshot, TaskCallbackRecord } from '../contracts.ts';

export const ACTIVE_DISPATCH_JOB_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'queued',
  'blocked_by_conflict',
  'waiting_lead_answer',
]);

export const BOARD_SETTLEMENT_EVENTS: ReadonlySet<string> = new Set([
  'workflow_updated',
  'affairs_updated',
  'blackboard_updated',
]);

const AFFAIR_KEY_RE = /^a-(\d+)$/i;

function optTrimmed(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeScopeAffairKey(raw?: string | null): string | null {
  const trimmed = optTrimmed(raw);
  if (!trimmed) return null;
  const match = trimmed.match(AFFAIR_KEY_RE);
  return match ? `A-${match[1]}` : trimmed;
}

export function isAffairSettled(affairs: GroupAffairsSnapshot | undefined, rawAffairKey: string): boolean {
  if (!affairs) return false;
  const targetKey = normalizeScopeAffairKey(rawAffairKey);
  if (!targetKey) return true;
  const terminal = [...affairs.done, ...(affairs.dropped ?? [])];
  return terminal.some((affair) => normalizeScopeAffairKey(affair.affairKey) === targetKey);
}

export function isWaveSettled(snapshot: DispatchJobsSnapshot | undefined, rawWaveId: string): boolean {
  if (!snapshot) return false;
  const targetWaveId = optTrimmed(rawWaveId);
  if (!targetWaveId) return true;
  return !snapshot.jobs.some(
    (job) => optTrimmed(job.waveId) === targetWaveId && ACTIVE_DISPATCH_JOB_STATUSES.has(job.status),
  );
}

export interface CallbackScopeEvalContext {
  readonly affairs?: GroupAffairsSnapshot;
  readonly dispatchSnapshot?: DispatchJobsSnapshot;
}

export function isScopedCallbackReady(callback: TaskCallbackRecord, ctx: CallbackScopeEvalContext): boolean {
  const affairKey = optTrimmed(callback.affairKey ?? callback.options.affairKey);
  const waveId = optTrimmed(callback.waveId ?? callback.options.waveId);
  if (!affairKey && !waveId) return true;
  if (affairKey && !isAffairSettled(ctx.affairs, affairKey)) return false;
  if (waveId && !isWaveSettled(ctx.dispatchSnapshot, waveId)) return false;
  return true;
}

export function collectPendingConversationThreadIds(
  callbacks: readonly TaskCallbackRecord[],
  includeMain = false,
): Array<string | null> {
  const threadIds = new Set<string | null>();
  if (includeMain) threadIds.add(null);
  for (const cb of callbacks) {
    if (cb.targetKind === 'conversation') threadIds.add(cb.threadId ?? null);
  }
  return [...threadIds];
}

export function settlementConversationId(envelope: DaemonStreamEnvelope): string | undefined {
  if (envelope.conversationId) return envelope.conversationId;
  const { payload } = envelope;
  return 'conversationId' in payload && typeof payload.conversationId === 'string' ? payload.conversationId : undefined;
}

// A partial batch would send the previous answer before the newest queued prompt has a reply.
export function unansweredTrigger(
  ready: readonly TaskCallbackRecord[], messages: readonly ChatMessageRecord[],
): string | undefined {
  const triggers = new Set(ready.map((cb) => cb.triggerMessageId));
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (triggers.has(message.id)) return message.id;
    if (message.senderKind === 'partner') break;
  }
  return undefined;
}
