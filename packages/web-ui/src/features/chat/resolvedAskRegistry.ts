/**
 * Purpose: Bounded LRU registry tracking resolved/cancelled ask_question tickets, submitted answers, and live step snapshots.
 * Context: Prevents false-positive SettledAskDock fallback and preserves submitted Q&A across live turns, settled messages, and reloads.
 * Exports/Usage: Export recordResolvedAskTicket, recordAskTicketResponse, recordResolvedAskTicketFromRecord, getResolvedAskTicketEntry, listResolvedAskTicketsForScope, subscribeResolvedAskRegistry.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), ../../types/index.ts, ./askQuestionTimeline.ts.
 */
import type {
  DaemonStreamEnvelope,
  PermissionRespondInput,
  PermissionTicketRecord,
  ResolvedAskQuestionItem,
} from '../../types/index.ts';
import { isAskQuestionTool } from './askQuestionTimeline.ts';

export const MAX_RESOLVED_ASK_ENTRIES = 64;
const MAX_STEP_SNAPSHOT_ENTRIES = 16;

export interface ResolvedAskTicketEntry {
  readonly requestId: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly resolvedAtMs: number;
  readonly summary?: string;
  readonly questions?: readonly ResolvedAskQuestionItem[];
  readonly answers?: Readonly<Record<string, string>>;
  readonly customText?: string;
  readonly status?: 'selected' | 'cancelled';
  readonly selectedOptionId?: string;
}

export interface ResolvedAskTicketInput {
  readonly requestId: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly resolvedAtMs?: number;
  readonly userHandled?: boolean;
  readonly summary?: string;
  readonly questions?: readonly ResolvedAskQuestionItem[];
  readonly answers?: Readonly<Record<string, string>>;
  readonly customText?: string;
  readonly status?: 'selected' | 'cancelled';
  readonly selectedOptionId?: string;
}

export interface AskStepSnapshot {
  readonly stepIdx: number;
  readonly selections: Readonly<Record<number, readonly string[]>>;
  readonly customTexts: Readonly<Record<number, string>>;
}

const resolvedAskLru = new Map<string, ResolvedAskTicketEntry>();
const userHandledAskLru = new Map<string, true>();
const stepSnapshotByRequestId = new Map<string, AskStepSnapshot>();
const listeners = new Set<() => void>();
let registryVersion = 0;

function notifyRegistryChange(): void {
  registryVersion += 1;
  for (const listener of listeners) listener();
}

export function subscribeResolvedAskRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getResolvedAskRegistryVersion(): number {
  return registryVersion;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function cleanAnswers(raw?: Readonly<Record<string, string>>): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const kt = k.trim();
    const vt = typeof v === 'string' ? v.trim() : '';
    if (kt && vt) out[kt] = vt;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isAskPermissionTicket(
  ticket: Pick<PermissionTicketRecord, 'toolName' | 'questions'> | null | undefined,
): boolean {
  if (!ticket) return false;
  return isAskQuestionTool({ toolName: ticket.toolName }) || Boolean(ticket.questions?.length);
}

export function markUserHandledAskTicket(requestId: string): void {
  const id = requestId.trim();
  if (!id) return;
  setBoundedLru(userHandledAskLru, id, true, MAX_RESOLVED_ASK_ENTRIES);
}

export function isAskTicketUserHandled(requestId: string): boolean {
  return userHandledAskLru.has(requestId.trim());
}

function mergeResolvedEntry(
  requestId: string,
  conversationId: string,
  input: ResolvedAskTicketInput,
  resolvedAtMs: number,
  prev?: ResolvedAskTicketEntry,
): ResolvedAskTicketEntry {
  const summary = input.summary?.trim() || prev?.summary;
  const questions = input.questions?.length ? input.questions : prev?.questions;
  const answers = cleanAnswers(input.answers) ?? prev?.answers;
  const customText = input.customText?.trim() || prev?.customText;
  const selectedOptionId = input.selectedOptionId ?? prev?.selectedOptionId;
  const hasAnswer = Boolean((answers && Object.keys(answers).length > 0) || customText);
  const status = prev?.status === 'selected' && hasAnswer ? 'selected' : (input.status ?? prev?.status);
  return {
    requestId,
    conversationId,
    threadId: input.threadId !== undefined ? (input.threadId ?? null) : (prev?.threadId ?? null),
    resolvedAtMs,
    ...(summary ? { summary } : {}),
    ...(questions?.length ? { questions } : {}),
    ...(answers ? { answers } : {}),
    ...(customText ? { customText } : {}),
    ...(status ? { status } : {}),
    ...(selectedOptionId ? { selectedOptionId } : {}),
  };
}

export function recordResolvedAskTicket(input: ResolvedAskTicketInput): void {
  const requestId = input.requestId.trim();
  const conversationId = input.conversationId.trim();
  if (!requestId || !conversationId) return;
  const resolvedAtMs = input.resolvedAtMs !== undefined && Number.isFinite(input.resolvedAtMs) ? input.resolvedAtMs : Date.now();
  const entry = mergeResolvedEntry(requestId, conversationId, input, resolvedAtMs, resolvedAskLru.get(requestId));
  setBoundedLru(resolvedAskLru, requestId, entry, MAX_RESOLVED_ASK_ENTRIES);
  if (input.userHandled) markUserHandledAskTicket(requestId);
  notifyRegistryChange();
}

export function recordAskTicketResponse(
  ticket: PermissionTicketRecord,
  payload: PermissionRespondInput,
  threadId?: string | null,
): void {
  recordResolvedAskTicket({
    requestId: ticket.requestId,
    conversationId: ticket.conversationId,
    threadId: threadId !== undefined ? threadId : (ticket.threadId ?? null),
    summary: ticket.summary,
    questions: ticket.questions,
    answers: payload.answers,
    customText: payload.customText,
    selectedOptionId: payload.optionId,
    status: payload.cancelled ? 'cancelled' : 'selected',
    userHandled: true,
  });
}

export function recordResolvedAskTicketFromRecord(ticket: PermissionTicketRecord): void {
  if (ticket.status === 'pending' || !isAskPermissionTicket(ticket)) return;
  const ms = Date.parse(ticket.resolvedAt ?? ticket.createdAt);
  const hasAnswer = Boolean((ticket.answers && Object.keys(ticket.answers).length > 0) || ticket.customText?.trim());
  recordResolvedAskTicket({
    requestId: ticket.requestId,
    conversationId: ticket.conversationId,
    threadId: ticket.threadId ?? null,
    resolvedAtMs: Number.isFinite(ms) ? ms : Date.now(),
    summary: ticket.summary,
    questions: ticket.questions,
    answers: ticket.answers,
    customText: ticket.customText,
    selectedOptionId: ticket.selectedOptionId,
    status: ticket.status,
    userHandled: ticket.status === 'selected' || hasAnswer,
  });
}

export function getResolvedAskTicketEntry(requestId: string): ResolvedAskTicketEntry | undefined {
  return resolvedAskLru.get(requestId.trim());
}

export function listResolvedAskTicketsForScope(params: {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly minResolvedAtMs?: number;
  readonly requestIds?: readonly string[];
}): ResolvedAskTicketEntry[] {
  const targetThreadId = params.threadId ?? null;
  const idFilter = params.requestIds?.length ? new Set(params.requestIds) : null;
  const out: ResolvedAskTicketEntry[] = [];
  for (const entry of resolvedAskLru.values()) {
    if (entry.conversationId !== params.conversationId || (entry.threadId ?? null) !== targetThreadId) continue;
    if (idFilter && !idFilter.has(entry.requestId)) continue;
    if (params.minResolvedAtMs !== undefined && Number.isFinite(params.minResolvedAtMs) && entry.resolvedAtMs < params.minResolvedAtMs) continue;
    out.push(entry);
  }
  return out;
}

export function isAskTicketResolved(requestId: string): boolean {
  return resolvedAskLru.has(requestId.trim());
}

function matchesTurnWindow(resolvedAtMs: number, minCreatedMs?: number, maxCreatedMs?: number): boolean {
  if (minCreatedMs !== undefined && Number.isFinite(minCreatedMs) && resolvedAtMs < minCreatedMs) return false;
  if (maxCreatedMs !== undefined && Number.isFinite(maxCreatedMs) && resolvedAtMs > maxCreatedMs) return false;
  return true;
}

export function hasResolvedAskTicketForTurn(params: {
  readonly conversationId: string; readonly threadId?: string | null;
  readonly minCreatedMs?: number; readonly maxCreatedMs?: number; readonly requestIds?: readonly string[];
}): boolean {
  const targetThreadId = params.threadId ?? null;
  for (const entry of resolvedAskLru.values()) {
    if (entry.conversationId !== params.conversationId || (entry.threadId ?? null) !== targetThreadId) continue;
    if (params.requestIds?.includes(entry.requestId)) return true;
    if (matchesTurnWindow(entry.resolvedAtMs, params.minCreatedMs, params.maxCreatedMs)) return true;
  }
  return false;
}

function findTicketInPermissions(
  permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>,
  requestId: string,
  conversationId?: string,
): PermissionTicketRecord | undefined {
  if (conversationId) {
    const hit = permissionsByConv[conversationId]?.find((t) => t.requestId === requestId);
    if (hit) return hit;
  }
  for (const list of Object.values(permissionsByConv)) {
    const hit = list.find((t) => t.requestId === requestId);
    if (hit) return hit;
  }
  return undefined;
}

export function collectResolvedAskFromEnvelope(
  envelope: DaemonStreamEnvelope,
  permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>,
  out: ResolvedAskTicketInput[],
): void {
  const { payload } = envelope;
  if (payload.type === 'permission_ticket') {
    const t = payload.ticket;
    if (t.status === 'pending' || !isAskPermissionTicket(t)) return;
    const ms = Date.parse(t.resolvedAt ?? t.createdAt);
    out.push({
      requestId: t.requestId, conversationId: t.conversationId, threadId: t.threadId ?? null,
      resolvedAtMs: Number.isFinite(ms) ? ms : Date.now(), summary: t.summary, questions: t.questions,
      answers: t.answers, customText: t.customText, status: t.status, selectedOptionId: t.selectedOptionId,
      userHandled: t.status === 'selected',
    });
    return;
  }
  if (payload.type === 'turn_event' && payload.event.kind === 'permission_resolved') {
    const t = findTicketInPermissions(permissionsByConv, payload.event.requestId, envelope.conversationId);
    if (!t || !isAskPermissionTicket(t)) return;
    const ms = Date.parse(envelope.timestamp);
    out.push({
      requestId: t.requestId, conversationId: t.conversationId, threadId: t.threadId ?? null,
      resolvedAtMs: Number.isFinite(ms) ? ms : Date.now(), summary: t.summary, questions: t.questions,
      status: payload.event.outcome, selectedOptionId: payload.event.optionId,
      userHandled: payload.event.outcome === 'selected',
    });
  }
}

export function preserveUnsentAskCustomText(params: {
  readonly requestId: string; readonly conversationId: string; readonly threadId: string | null;
  readonly customTexts: Readonly<Record<number, string>>; readonly currentDraft: string;
  readonly stillPending: boolean; readonly setDraft: (conversationId: string, threadId: string | null, text: string) => void;
}): boolean {
  if (params.stillPending || isAskTicketUserHandled(params.requestId)) return false;
  const parts = Object.keys(params.customTexts).sort((a, b) => Number(a) - Number(b))
    .map((k) => params.customTexts[Number(k)]?.trim() ?? '').filter(Boolean);
  if (parts.length === 0) return false;
  const unsent = parts.join('\n');
  if (params.currentDraft.trim().length === 0) { params.setDraft(params.conversationId, params.threadId, unsent); return true; }
  if (!params.currentDraft.includes(unsent)) { params.setDraft(params.conversationId, params.threadId, `${params.currentDraft.trimEnd()}\n${unsent}`); return true; }
  return false;
}

export function syncAskStepSnapshot(requestId: string, snapshot: AskStepSnapshot): void {
  const id = requestId.trim();
  if (id) setBoundedLru(stepSnapshotByRequestId, id, snapshot, MAX_STEP_SNAPSHOT_ENTRIES);
}
export function getAskStepSnapshot(requestId: string): AskStepSnapshot | null { return stepSnapshotByRequestId.get(requestId.trim()) ?? null; }
export function clearAskStepSnapshot(requestId: string): void { stepSnapshotByRequestId.delete(requestId.trim()); }
export function clearResolvedAskRegistry(): void { resolvedAskLru.clear(); userHandledAskLru.clear(); stepSnapshotByRequestId.clear(); notifyRegistryChange(); }
export function getResolvedAskRegistrySize(): number { return resolvedAskLru.size; }
