/**
 * Purpose: Pure parsing, sanitization, and option-matching helpers for ACP permission and elicitation gates.
 * Context: Keeps acp-permission-gate.ts <= 500 lines while preventing multi-line/oversized tool titles from polluting toolName.
 * Exports/Usage: Export parsePermissionRequestMeta, sanitizePermissionToolName, pickAutoAllowOption, pickRejectOption, isRejectionOption, matchAnswerOptionId, buildDenialDiagnostic, readNonEmptyString, firstNonEmptyString.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./claude-session-helpers.ts, ./user-question-policy.ts.
 */
import type { PermissionOption, PermissionQuestionItem } from '../contracts.ts';
import { extractStructuredPermissionQuestions, isInteractiveUserQuestionToolName } from './claude-session-helpers.ts';
import type { PermissionDenialDiagnostic } from './user-question-policy.ts';

const MAX_TOOL_NAME_CHARS = 64;
const RECOMMENDED_SUFFIX_RE = /\s*\(\s*recommended\s*\)\s*$/i;
const MCP_PREFIXED_TOOL_RE = /^mcp__.+?__(.+)$/;
const CLEAN_SHORT_TOOL_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const v of values) {
    const s = readNonEmptyString(v);
    if (s) return s;
  }
  return undefined;
}

function firstRecord(values: readonly unknown[]): Record<string, unknown> | undefined {
  for (const v of values) {
    const rec = asRecord(v);
    if (rec) return rec;
  }
  return undefined;
}

function stripRecommended(value: string): string {
  return value.replace(RECOMMENDED_SUFFIX_RE, '').trim();
}

export function sanitizePermissionToolName(raw: string | undefined): string {
  if (!raw) return 'unknown_tool';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const firstLine = lines[0];
  if (!firstLine) return 'unknown_tool';
  if (firstLine.length <= MAX_TOOL_NAME_CHARS) return firstLine;
  return `${firstLine.slice(0, MAX_TOOL_NAME_CHARS - 3).trimEnd()}...`;
}

export function parsePermissionOptions(rawOptions: unknown): PermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const parsed: PermissionOption[] = [];
  for (const item of rawOptions) {
    const obj = asRecord(item);
    const optionId = readNonEmptyString(obj?.optionId);
    const name = readNonEmptyString(obj?.name);
    if (!optionId || !name) continue;
    const kind = readNonEmptyString(obj?.kind);
    parsed.push({ optionId, name, ...(kind ? { kind } : {}) });
  }
  return parsed;
}

export function pickAutoAllowOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  if (options.length === 0) return undefined;
  return options.find((opt) => /allow/i.test(opt.kind ?? '') || /allow/i.test(opt.optionId)) ?? options[0];
}

export function isRejectionOption(option: PermissionOption): boolean {
  return /reject|deny|decline|cancel/i.test(option.kind ?? '') || /^(?:reject|deny|decline|cancel)/i.test(option.optionId);
}

export function pickRejectOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find(isRejectionOption);
}

export function matchAnswerOptionId(
  options: readonly PermissionOption[],
  answers: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!answers || options.length === 0) return undefined;
  for (const rawVal of Object.values(answers)) {
    const val = readNonEmptyString(rawVal);
    if (!val) continue;
    const exact = options.find((opt) => opt.optionId === val || opt.name === val);
    if (exact) return exact.optionId;
    const clean = stripRecommended(val);
    const cleanLower = clean.toLowerCase();
    const stripped = options.find(
      (opt) =>
        stripRecommended(opt.name) === clean ||
        stripRecommended(opt.optionId) === clean ||
        stripRecommended(opt.name).toLowerCase() === cleanLower ||
        stripRecommended(opt.optionId).toLowerCase() === cleanLower,
    );
    if (stripped) return stripped.optionId;
  }
  return undefined;
}

function derivePermissionQuestions(
  isUserQuestion: boolean,
  isInteractionQuestion: boolean,
  rawInput: Record<string, unknown> | undefined,
  summary: string,
  options: readonly PermissionOption[],
): PermissionQuestionItem[] | undefined {
  if (!isUserQuestion) return undefined;
  const extracted = extractStructuredPermissionQuestions(rawInput);
  if (extracted?.length) return extracted;
  if (!isInteractionQuestion) return undefined;
  return [{ question: summary, options: options.map((o) => ({ label: o.name })) }];
}

function resolvePreferredPermissionToolName(
  rawCallName: string | undefined,
  rawTopToolName: string | undefined,
  rawCallKind: string | undefined,
  rawTopKind: string | undefined,
  rawTitle: string | undefined,
): string | undefined {
  const mcpSource = rawCallName ?? rawTopToolName;
  if (mcpSource && MCP_PREFIXED_TOOL_RE.test(mcpSource) && rawTitle && CLEAN_SHORT_TOOL_ID_RE.test(rawTitle)) {
    return rawTitle;
  }
  return firstNonEmptyString([rawCallName, rawTopToolName, rawCallKind, rawTopKind, rawTitle]);
}

export function parsePermissionRequestMeta(params: unknown): {
  toolName: string;
  summary: string;
  options: PermissionOption[];
  isUserQuestion: boolean;
  questions?: PermissionQuestionItem[];
} {
  const raw = asRecord(params);
  const rawToolCall = asRecord(raw?.toolCall);
  const rawTitle = readNonEmptyString(rawToolCall?.title);
  const rawCallName = readNonEmptyString(rawToolCall?.name);
  const rawTopToolName = readNonEmptyString(raw?.toolName);
  const rawPreferredName = resolvePreferredPermissionToolName(
    rawCallName,
    rawTopToolName,
    readNonEmptyString(rawToolCall?.kind),
    readNonEmptyString(raw?.kind),
    rawTitle,
  );
  const toolName = sanitizePermissionToolName(rawPreferredName);
  const summary = firstNonEmptyString([rawTitle, raw?.message]) ?? toolName;
  const rawInput = firstRecord([rawToolCall?.rawInput, rawToolCall?.input, raw?.input]);
  const isInteractionQuestion = (readNonEmptyString(rawToolCall?.toolCallId) ?? '').startsWith('interaction_');
  const candidateNames = [toolName, rawCallName ?? '', rawTopToolName ?? '', rawTitle ?? ''];
  const isUserQuestion = isInteractionQuestion || candidateNames.some(isInteractiveUserQuestionToolName);
  const options = parsePermissionOptions(raw?.options);
  const questions = derivePermissionQuestions(isUserQuestion, isInteractionQuestion, rawInput, summary, options);
  return { toolName, summary, options, isUserQuestion, ...(questions?.length ? { questions } : {}) };
}

export function buildDenialDiagnostic(
  code: PermissionDenialDiagnostic['code'],
  toolName: string,
  reason: string,
  explanation: string,
): PermissionDenialDiagnostic {
  return { code, reason, explanation, toolName };
}
