/**
 * Purpose: Extracts and normalizes settled or live-resolved ask_question Q&A entries for display in SettledAskAnswersCard.
 * Context: Prioritizes daemon-persisted message.meta.resolvedAskAnswers, then resolvedAskRegistry, then historical trajectory tool calls.
 * Exports/Usage: Export SettledAskQaPair, SettledAskAnswerEntry, extractSettledAskAnswersFromMessage, extractSettledAskAnswersFromActiveTurn.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), ../../types/index.ts, ./askQuestionTimeline.ts, ./resolvedAskRegistry.ts.
 */
import {
  extractHistoricalTrajectory,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type NormalizedToolCall,
  type ResolvedAskQuestionItem,
} from '../../types/index.ts';
import {
  extractAskQuestionAnswer,
  extractAskQuestionPreview,
  extractStructuredAskQuestionsFromTool,
  isAskQuestionTool,
  type AskQuestionToolLike,
} from './askQuestionTimeline.ts';
import {
  getResolvedAskTicketEntry,
  listResolvedAskTicketsForScope,
  type ResolvedAskTicketEntry,
} from './resolvedAskRegistry.ts';

export interface SettledAskQaPair {
  readonly question: string;
  readonly header?: string;
  readonly answer?: string;
}

export interface SettledAskAnswerEntry {
  readonly requestId: string;
  readonly status: 'selected' | 'cancelled';
  readonly pairs: readonly SettledAskQaPair[];
  readonly customText?: string;
}

interface RawAskRecordLike {
  readonly requestId?: unknown;
  readonly toolName?: unknown;
  readonly summary?: unknown;
  readonly questions?: unknown;
  readonly answers?: unknown;
  readonly customText?: unknown;
  readonly selectedOptionId?: unknown;
  readonly status?: unknown;
}

const GENERIC_OPTION_IDS = new Set(['allow', 'allow_once', 'allow_always', 'deny', 'reject', 'reject_once', 'cancel', 'cancelled']);
const CANCELLED_TOOL_STATUSES = new Set(['cancelled', 'canceled', 'rejected', 'denied', 'failed', 'aborted']);
const PLACEHOLDER_OUTPUT_RE = /^(?:waiting|pending|presented|asked)/i;

const asRec = (v: unknown): Record<string, unknown> | null =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v)) ? (v as Record<string, unknown>) : null;

const readNonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function toAnswersMap(raw: unknown): Record<string, string> | undefined {
  const rec = asRec(raw);
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toQuestionsList(raw: unknown): ResolvedAskQuestionItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ResolvedAskQuestionItem[] = [];
  for (const item of raw) {
    const rec = asRec(item);
    const question = readNonEmpty(rec?.question);
    if (!question) continue;
    const header = readNonEmpty(rec?.header);
    out.push({ question, ...(header ? { header } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function lookupQuestionAnswer(
  q: ResolvedAskQuestionItem,
  idx: number,
  total: number,
  answers: Readonly<Record<string, string>> | undefined,
  customText: string | undefined,
  selectedOptionId: string | undefined,
): string | undefined {
  const direct = answers?.[q.question] ?? (q.header ? answers?.[q.header] : undefined) ?? answers?.[String(idx)];
  if (direct) return direct;
  if (total !== 1) return undefined;
  const firstVal = answers ? Object.values(answers).find((v) => v.trim().length > 0) : undefined;
  if (firstVal) return firstVal.trim();
  if (customText) return customText;
  if (selectedOptionId && !GENERIC_OPTION_IDS.has(selectedOptionId.toLowerCase())) return selectedOptionId;
  return undefined;
}

function buildPairsFromRecord(params: {
  questions?: readonly ResolvedAskQuestionItem[];
  answers?: Readonly<Record<string, string>>;
  customText?: string;
  selectedOptionId?: string;
  summary?: string;
}): SettledAskQaPair[] {
  const { questions, answers, customText, selectedOptionId, summary } = params;
  if (questions && questions.length > 0) {
    return questions.map((q, idx) => {
      const answer = lookupQuestionAnswer(q, idx, questions.length, answers, customText, selectedOptionId);
      const header = q.header && q.header !== q.question ? q.header : undefined;
      return { question: q.question, ...(header ? { header } : {}), ...(answer ? { answer } : {}) };
    });
  }
  if (answers && Object.keys(answers).length > 0) {
    return Object.entries(answers).map(([question, answer]) => ({ question, answer }));
  }
  if (summary || customText) {
    const answer = customText ?? (selectedOptionId && !GENERIC_OPTION_IDS.has(selectedOptionId.toLowerCase()) ? selectedOptionId : undefined);
    return [{ question: summary || '', ...(answer ? { answer } : {}) }].filter((p) => Boolean(p.question || p.answer));
  }
  return [];
}

function normalizeRecordToEntry(raw: RawAskRecordLike, fallbackId: string): SettledAskAnswerEntry | null {
  const requestId = readNonEmpty(raw.requestId) ?? fallbackId;
  const questions = toQuestionsList(raw.questions);
  const answers = toAnswersMap(raw.answers);
  const customText = readNonEmpty(raw.customText);
  const selectedOptionId = readNonEmpty(raw.selectedOptionId);
  const summary = readNonEmpty(raw.summary) ?? readNonEmpty(raw.toolName);
  const pairs = buildPairsFromRecord({ questions, answers, customText, selectedOptionId, summary });
  const extraCustom = customText && !pairs.some((p) => p.answer?.includes(customText)) ? customText : undefined;
  if (pairs.length === 0 && !extraCustom) return null;
  const hasAnswer = pairs.some((p) => Boolean(p.answer)) || Boolean(extraCustom);
  const status: 'selected' | 'cancelled' = hasAnswer ? 'selected' : (raw.status === 'cancelled' ? 'cancelled' : 'selected');
  return { requestId, status, pairs, ...(extraCustom ? { customText: extraCustom } : {}) };
}

function fromRegistryEntries(entries: readonly ResolvedAskTicketEntry[]): SettledAskAnswerEntry[] {
  const seen = new Set<string>();
  const out: SettledAskAnswerEntry[] = [];
  for (const e of entries) {
    if (seen.has(e.requestId)) continue;
    seen.add(e.requestId);
    const normalized = normalizeRecordToEntry(e, e.requestId);
    if (normalized) out.push(normalized);
  }
  return out;
}

function parseToolOutputRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try { return asRec(JSON.parse(trimmed)); } catch { return null; }
  }
  return asRec(raw);
}

function extractEntryFromToolCall(call: AskQuestionToolLike & { readonly toolCallId?: string; readonly requestId?: string }, idx: number): SettledAskAnswerEntry | null {
  if (!isAskQuestionTool(call)) return null;
  const statusLower = (call.status ?? '').trim().toLowerCase();
  if (statusLower === 'pending' || statusLower === 'running') return null;
  const id = readNonEmpty(call.requestId) ?? readNonEmpty(call.toolCallId) ?? `call_${idx}`;
  const qs = extractStructuredAskQuestionsFromTool(call) ?? undefined;
  const rawOut = call.output !== undefined ? call.output : call.result;
  const outRec = parseToolOutputRecord(rawOut);
  const mapAnswers = toAnswersMap(outRec?.answers);
  const custom = readNonEmpty(outRec?.customText);
  if (mapAnswers || custom) {
    return normalizeRecordToEntry({ requestId: id, questions: qs, answers: mapAnswers, customText: custom, status: 'selected' }, id);
  }
  if (typeof rawOut === 'string' && PLACEHOLDER_OUTPUT_RE.test(rawOut.trim())) {
    if (!CANCELLED_TOOL_STATUSES.has(statusLower)) return null;
    const pairs = qs?.map((q) => ({ question: q.question, ...(q.header && q.header !== q.question ? { header: q.header } : {}) })) ?? [];
    return pairs.length > 0 ? { requestId: id, status: 'cancelled', pairs } : null;
  }
  const ansText = extractAskQuestionAnswer(call, 280);
  if (ansText) {
    const fallbackQuestion = qs?.[0]?.question ?? extractAskQuestionPreview(call) ?? call.toolName ?? '';
    return normalizeRecordToEntry({ requestId: id, questions: qs, answers: qs?.length === 1 ? { [qs[0].question]: ansText } : undefined, customText: qs && qs.length > 1 ? ansText : undefined, summary: fallbackQuestion, status: 'selected' }, id);
  }
  if (!CANCELLED_TOOL_STATUSES.has(statusLower)) return null;
  const pairs = qs?.map((q) => ({ question: q.question, ...(q.header && q.header !== q.question ? { header: q.header } : {}) })) ?? [];
  return pairs.length > 0 ? { requestId: id, status: 'cancelled', pairs } : null;
}

export function extractSettledAskAnswersFromMessage(
  message: Pick<ChatMessageRecord, 'senderKind' | 'content' | 'meta'> | null | undefined,
): SettledAskAnswerEntry[] {
  if (!message || message.senderKind === 'user') return [];
  const meta = asRec(message.meta);
  if (Array.isArray(meta?.resolvedAskAnswers) && meta.resolvedAskAnswers.length > 0) {
    const out: SettledAskAnswerEntry[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < meta.resolvedAskAnswers.length; i += 1) {
      const rec = asRec(meta.resolvedAskAnswers[i]);
      if (!rec) continue;
      const entry = normalizeRecordToEntry(rec as RawAskRecordLike, `ask_${i}`);
      if (entry && !seen.has(entry.requestId)) { seen.add(entry.requestId); out.push(entry); }
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(meta?.resolvedAskRequestIds)) {
    const regEntries = meta.resolvedAskRequestIds
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => getResolvedAskTicketEntry(id))
      .filter((e): e is ResolvedAskTicketEntry => Boolean(e));
    const normalized = fromRegistryEntries(regEntries);
    if (normalized.length > 0) return normalized;
  }
  const traj = extractHistoricalTrajectory(message as ChatMessageRecord);
  const calls = traj?.toolCalls ?? [];
  return calls.map((call, idx) => extractEntryFromToolCall(call as AskQuestionToolLike & { toolCallId?: string }, idx))
    .filter((e): e is SettledAskAnswerEntry => Boolean(e));
}

export function extractSettledAskAnswersFromActiveTurn(turn: ActivePartnerTurn): SettledAskAnswerEntry[] {
  const startedMs = Date.parse(turn.startedAt);
  const regEntries = listResolvedAskTicketsForScope({
    conversationId: turn.conversationId,
    threadId: turn.threadId ?? null,
    ...(Number.isFinite(startedMs) ? { minResolvedAtMs: startedMs - 500 } : {}),
  });
  if (regEntries.length > 0) return fromRegistryEntries(regEntries);
  const calls = turn.toolCallOrder
    .map((id) => turn.toolCalls[id])
    .filter((c): c is NormalizedToolCall => Boolean(c));
  return calls.map((call, idx) => extractEntryFromToolCall(call, idx))
    .filter((e): e is SettledAskAnswerEntry => Boolean(e));
}
