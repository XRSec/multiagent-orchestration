/**
 * Purpose: Pure DOM-free extractors for Antigravity-style step checklists (update_steps/TodoWrite), live focus text (update_focus), and semantic tool summaries.
 * Context: Shared by live turns, settled execution process summaries, and managed subagent views across AGY and Claude Code.
 * Exports/Usage: Export StepChecklistStatus, StepChecklistItem, extractLatestStepChecklist, extractLatestFocusText, and extractToolSemanticSummary.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { NormalizedToolCall } from '../../types/index.ts';
import { resolveLiveActionTitles } from './liveActionTitle.ts';

export type StepChecklistStatus = 'done' | 'in_progress' | 'pending' | 'failed' | 'skipped';

export interface StepChecklistItem {
  readonly title: string;
  readonly status: StepChecklistStatus;
}

const CHECKLIST_TOOL_NAMES = new Set(['update_steps', 'todowrite', 'todo_write']);
const FOCUS_TOOL_NAMES = new Set(['update_focus']);

function normalizeToolKey(call: Pick<NormalizedToolCall, 'toolName' | 'canonicalName'>): string {
  return (call.toolName || call.canonicalName || '').trim().toLowerCase();
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeStepStatus(raw: unknown): StepChecklistStatus {
  const lower = readTrimmedString(raw).toLowerCase();
  if (lower === 'done' || lower === 'completed' || lower === 'success' || lower === 'succeeded') return 'done';
  if (lower === 'in_progress' || lower === 'in-progress' || lower === 'running' || lower === 'active') return 'in_progress';
  if (lower === 'failed' || lower === 'error') return 'failed';
  if (lower === 'skipped' || lower === 'cancelled' || lower === 'canceled') return 'skipped';
  return 'pending';
}

function parseStepChecklistEntry(entry: unknown): StepChecklistItem | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const status = normalizeStepStatus(rec.status ?? rec.Status ?? rec.state);
  const title = readTrimmedString(rec.title)
    || readTrimmedString(rec.Title)
    || readTrimmedString(rec.content)
    || readTrimmedString(rec.activeForm)
    || readTrimmedString(rec.task);
  return title ? { title, status } : null;
}

function extractChecklistArray(args: Record<string, unknown>): readonly unknown[] | null {
  for (const key of ['steps', 'Steps', 'todos', 'Todos'] as const) {
    if (Array.isArray(args[key])) return args[key] as readonly unknown[];
  }
  return null;
}

/** Returns the latest non-empty step checklist emitted via AGY `update_steps` or Claude Code `TodoWrite`. */
export function extractLatestStepChecklist(calls: readonly NormalizedToolCall[]): StepChecklistItem[] {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (!call) continue;
    const key = normalizeToolKey(call);
    const canon = call.canonicalName.trim().toLowerCase();
    if (!CHECKLIST_TOOL_NAMES.has(key) && !CHECKLIST_TOOL_NAMES.has(canon)) continue;
    const rawList = extractChecklistArray(call.arguments);
    if (!rawList) continue;
    const items = rawList
      .map(parseStepChecklistEntry)
      .filter((item): item is StepChecklistItem => item !== null);
    if (items.length > 0) return items;
  }
  return [];
}

/** Returns the latest non-empty focus phrase emitted via AGY `update_focus`. */
export function extractLatestFocusText(calls: readonly NormalizedToolCall[]): string | null {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (!call) continue;
    const key = normalizeToolKey(call);
    const canon = call.canonicalName.trim().toLowerCase();
    if (!FOCUS_TOOL_NAMES.has(key) && !FOCUS_TOOL_NAMES.has(canon)) continue;
    const focus = readTrimmedString(call.arguments.focus) || readTrimmedString(call.arguments.Focus);
    if (focus) return focus;
  }
  return null;
}

const SUMMARY_ARG_KEYS = ['toolSummary', 'tool_summary', 'description', 'Description'] as const;

/** Extracts semantic summary text from `call.summary`, AGY `toolSummary`, or Claude Code `description`. */
export function extractToolSemanticSummary(call: Pick<NormalizedToolCall, 'summary' | 'arguments'>): string {
  const direct = readTrimmedString(call.summary);
  if (direct) return direct;
  for (const key of SUMMARY_ARG_KEYS) {
    const val = readTrimmedString(call.arguments[key]);
    if (val) return val;
  }
  return '';
}

/** Resolves the bottom live working label: active tool action -> latest update_focus -> thinking-next/thinking fallback. */
export function resolveLiveWorkingStatusText(
  calls: readonly NormalizedToolCall[],
  hasThinking = false,
): string | null {
  const activeTitles = resolveLiveActionTitles(calls);
  if (activeTitles.length > 0) return activeTitles[0];
  const focus = extractLatestFocusText(calls);
  if (focus) return focus;
  if (calls.length > 0) return i18n.t('chat:liveTurn.thinkingNext');
  return hasThinking ? i18n.t('chat:liveTurn.thinking') : null;
}
