/**
 * Purpose: Bounded ask_question answer registry and message-meta resolvers for live & persisted Q&A visibility.
 * Context: Bridges respondScopePermissionTicket, handlePermissionResolved, and settled/error chat message meta across AGY & Claude Code.
 * Exports/Usage: Export ResolvedAskAnswerRecord, isAskQuestionTicket, recordPendingAskAnswer, finalizeAskAnswerRecord, resolveTurnAskAnswers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts.
 */
import type { PermissionQuestionItem, PermissionResponseInput } from '@multiagent/agent-bridge/contracts';
import type { PermissionTicketRecord } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

export type AskQuestionItem = PermissionQuestionItem;

export interface ResolvedAskAnswerRecord {
  readonly requestId: string;
  readonly toolName: string;
  readonly summary?: string;
  readonly questions?: AskQuestionItem[];
  readonly answers?: Record<string, string>;
  readonly customText?: string;
  readonly selectedOptionId?: string;
  readonly status: 'selected' | 'cancelled';
  readonly resolvedAt: string;
}

const MAX_RECORDED_ASK_ANSWERS = 500;
const ASK_QUESTION_TOOLS = new Set(['ask_question', 'askuserquestion', 'ask_user_question', 'request_user_input']);

const recordedAskAnswers = new Map<string, ResolvedAskAnswerRecord>();
const turnResolvedAskIdsByTracker = new WeakMap<ActiveTurnTracker, string[]>();

function setBoundedAskRecord(requestId: string, record: ResolvedAskAnswerRecord): void {
  if (recordedAskAnswers.has(requestId)) recordedAskAnswers.delete(requestId);
  recordedAskAnswers.set(requestId, record);
  while (recordedAskAnswers.size > MAX_RECORDED_ASK_ANSWERS) {
    const oldest = recordedAskAnswers.keys().next().value;
    if (oldest === undefined) break;
    recordedAskAnswers.delete(oldest);
  }
}

function normalizeAnswersMap(answers?: Record<string, string>): Record<string, string> | undefined {
  if (!answers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(answers)) {
    const k = key.trim();
    const v = typeof val === 'string' ? val.trim() : '';
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isAskQuestionTicket(ticket: Pick<PermissionTicketRecord, 'toolName' | 'questions'>): boolean {
  if (ticket.questions && ticket.questions.length > 0) return true;
  const lower = ticket.toolName.trim().toLowerCase();
  const base = lower.startsWith('mcp__') ? lower.replace(/^mcp__.*?__/, '') : lower;
  return ASK_QUESTION_TOOLS.has(base);
}

export function recordResolvedAskRequestId(tracker: ActiveTurnTracker | null, requestId: string): void {
  if (!tracker) return;
  const list = turnResolvedAskIdsByTracker.get(tracker) ?? [];
  if (!list.includes(requestId)) list.push(requestId);
  turnResolvedAskIdsByTracker.set(tracker, list);
}

export function getTurnResolvedAskRequestIds(settled: ActiveTurnTracker | null | undefined): string[] | undefined {
  const ids = settled ? turnResolvedAskIdsByTracker.get(settled) : undefined;
  return ids && ids.length > 0 ? [...ids] : undefined;
}

export function recordPendingAskAnswer(
  ticket: PermissionTicketRecord,
  input: Omit<PermissionResponseInput, 'requestId'>,
): void {
  if (!isAskQuestionTicket(ticket)) return;
  const answers = normalizeAnswersMap(input.answers);
  const customText = input.customText?.trim() || undefined;
  const status: 'selected' | 'cancelled' = input.cancelled ? 'cancelled' : 'selected';
  setBoundedAskRecord(ticket.requestId, {
    requestId: ticket.requestId,
    toolName: ticket.toolName,
    ...(ticket.summary ? { summary: ticket.summary } : {}),
    ...(ticket.questions?.length ? { questions: ticket.questions } : {}),
    ...(answers ? { answers } : {}),
    ...(customText ? { customText } : {}),
    ...(input.optionId ? { selectedOptionId: input.optionId } : {}),
    status,
    resolvedAt: new Date().toISOString(),
  });
}

export function rollbackPendingAskAnswer(requestId: string): void {
  recordedAskAnswers.delete(requestId);
}

function hasSubmittedAnswerPayload(record?: ResolvedAskAnswerRecord): boolean {
  return Boolean((record?.answers && Object.keys(record.answers).length > 0) || record?.customText);
}

export function finalizeAskAnswerRecord(
  ticket: PermissionTicketRecord,
  resolution: { status: 'selected' | 'cancelled'; selectedOptionId?: string; resolvedAt?: string },
): ResolvedAskAnswerRecord | undefined {
  if (!isAskQuestionTicket(ticket)) return undefined;
  const prev = recordedAskAnswers.get(ticket.requestId);
  const status: 'selected' | 'cancelled' =
    prev?.status === 'selected' && hasSubmittedAnswerPayload(prev) ? 'selected' : resolution.status;
  const summary = prev?.summary ?? (ticket.summary || undefined);
  const questions = prev?.questions?.length ? prev.questions : ticket.questions?.length ? ticket.questions : undefined;
  const selectedOptionId = resolution.selectedOptionId ?? prev?.selectedOptionId;
  const next: ResolvedAskAnswerRecord = {
    requestId: ticket.requestId,
    toolName: prev?.toolName ?? ticket.toolName,
    ...(summary ? { summary } : {}),
    ...(questions ? { questions } : {}),
    ...(prev?.answers ? { answers: prev.answers } : {}),
    ...(prev?.customText ? { customText: prev.customText } : {}),
    ...(selectedOptionId ? { selectedOptionId } : {}),
    status,
    resolvedAt: resolution.resolvedAt ?? prev?.resolvedAt ?? new Date().toISOString(),
  };
  setBoundedAskRecord(ticket.requestId, next);
  return next;
}

export function attachAskAnswerFieldsToTicket(ticket: PermissionTicketRecord): PermissionTicketRecord {
  const rec = recordedAskAnswers.get(ticket.requestId);
  if (!rec || (!rec.answers && !rec.customText)) return ticket;
  return {
    ...ticket,
    ...(rec.answers ? { answers: rec.answers } : {}),
    ...(rec.customText ? { customText: rec.customText } : {}),
  } as PermissionTicketRecord;
}

function buildFallbackRecordFromTicket(ticket: PermissionTicketRecord): ResolvedAskAnswerRecord {
  return {
    requestId: ticket.requestId,
    toolName: ticket.toolName,
    ...(ticket.summary ? { summary: ticket.summary } : {}),
    ...(ticket.questions?.length ? { questions: ticket.questions } : {}),
    ...(ticket.selectedOptionId ? { selectedOptionId: ticket.selectedOptionId } : {}),
    status: ticket.status === 'selected' ? 'selected' : 'cancelled',
    resolvedAt: ticket.resolvedAt ?? ticket.createdAt,
  };
}

export function resolveTurnAskAnswers(
  store: Pick<DaemonSqliteStore, 'getPermissionTicket'>,
  requestIds: readonly string[] | undefined,
): ResolvedAskAnswerRecord[] | undefined {
  if (!requestIds || requestIds.length === 0) return undefined;
  const seen = new Set<string>();
  const out: ResolvedAskAnswerRecord[] = [];
  for (const rawId of requestIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cached = recordedAskAnswers.get(id);
    if (cached) {
      out.push(cached);
      continue;
    }
    const ticket = store.getPermissionTicket(id);
    if (ticket && isAskQuestionTicket(ticket)) out.push(buildFallbackRecordFromTicket(ticket));
  }
  return out.length > 0 ? out : undefined;
}

export function getRecordedAskAnswer(requestId: string): ResolvedAskAnswerRecord | undefined {
  return recordedAskAnswers.get(requestId);
}

export function clearRecordedAskAnswers(): void {
  recordedAskAnswers.clear();
}
