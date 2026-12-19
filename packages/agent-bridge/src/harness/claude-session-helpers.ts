/**
 * Purpose: Pure helper utilities for Claude Code stream-json parsing, permission resolution, and Ultracode flag-settings patching.
 * Context: Keeps ClaudeCodeHarnessAdapter compact while enforcing Ultracode + effortLevel co-preservation on config updates.
 * Exports/Usage: Export buildClaudeFlagSettingsPatch, resolveClaudePermissionPolicy, buildClaudeToolCall, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, and ./claude-code-stdio-transport.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  NormalizedToolCall,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PermissionOption,
  PermissionPolicy,
  PermissionQuestionItem,
  PermissionQuestionOption,
  SessionPermissionMode,
  SessionRuntimeConfigPatch,
  TurnUsageMetrics,
} from '../contracts.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import { clampEffortForClaude, parseClaudeToolIdentity } from './claude-code-stdio-transport.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type DistributiveEventPayload = DistributiveOmit<
  NormalizedTurnEvent,
  'seq' | 'sessionId' | 'partnerId' | 'timestamp' | 'isReplay'
>;

export interface PendingClaudePermission {
  cliRequestId: string;
  originalInput: Record<string, unknown>;
  toolUseID?: string;
}

export const MAX_TRACKED_TOOL_CALLS = 2_000;
export const CLAUDE_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function pickNonNegInt(src: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.floor(val);
  }
  return undefined;
}

function buildClaudeUsageMetrics(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  cacheReadInputTokens: number | undefined,
  cacheCreationInputTokens: number | undefined,
  explicitTotal: number | undefined,
): TurnUsageMetrics | undefined {
  const out: TurnUsageMetrics = {};
  let contextSum = 0;
  let hasContext = false;
  if (inputTokens !== undefined) { out.inputTokens = inputTokens; contextSum += inputTokens; hasContext = true; }
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadInputTokens !== undefined) { out.cacheReadInputTokens = cacheReadInputTokens; contextSum += cacheReadInputTokens; hasContext = true; }
  if (cacheCreationInputTokens !== undefined) { out.cacheCreationInputTokens = cacheCreationInputTokens; contextSum += cacheCreationInputTokens; hasContext = true; }
  const totalContextTokens = explicitTotal ?? (hasContext ? contextSum : undefined);
  if (totalContextTokens !== undefined) out.totalContextTokens = totalContextTokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseClaudeUsageObject(src: Record<string, unknown> | undefined): TurnUsageMetrics | undefined {
  if (!src) return undefined;
  return buildClaudeUsageMetrics(
    pickNonNegInt(src, ['input_tokens', 'inputTokens']),
    pickNonNegInt(src, ['output_tokens', 'outputTokens']),
    pickNonNegInt(src, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens']),
    pickNonNegInt(src, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_creation_tokens']),
    pickNonNegInt(src, ['total_context_tokens', 'totalContextTokens']),
  );
}

export function extractClaudeTurnUsage(frame: Record<string, unknown>): TurnUsageMetrics | undefined {
  return (
    parseClaudeUsageObject(asRecord(asRecord(frame.message)?.usage)) ??
    parseClaudeUsageObject(asRecord(frame.usage))
  );
}

const HTTP_ERROR_STATUS_KEYS = [
  'status',
  'statusCode',
  'status_code',
  'httpStatus',
  'http_status',
  'api_error_status',
  'apiErrorStatus',
] as const;

export function redactClaudeErrorText(text: string): string {
  return text
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_REFRESH_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(
      /"(x-api-key|api_?key|auth_?token|access_?token|refresh_?token|id_?token|client_?secret|authorization)"(\s*:\s*)"[^"]*"/gi,
      '"$1"$2"[REDACTED]"',
    )
    .replace(
      /\b(x-api-key|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization)\b(\s*[:=]\s*)(?!Bearer\b|Basic\b)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/([?&](?:api_?key|key|token|access_token|auth)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
}

function readSafeHttpErrorStatus(src: Record<string, unknown> | undefined): number | undefined {
  if (!src) return undefined;
  for (const key of HTTP_ERROR_STATUS_KEYS) {
    const raw = src[key];
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599) return raw;
    if (typeof raw === 'string' && /^\s*(4\d{2}|5\d{2})\s*$/.test(raw)) return Number(raw.trim());
  }
  return undefined;
}

function hasAnchoredHttpStatus(text: string, status: number): boolean {
  const s = String(status);
  const anchored = [
    new RegExp(`(?:^|[\\s(\\[{,;])(?:api(?:\\s+error)?|http(?:\\/\\d+(?:\\.\\d+)?)?|status(?:[_ -]?code)?|http[_ -]?status|error[_ -]?code|api[_ -]?error[_ -]?status)\\s*[:=#/\\-]?\\s*${s}(?=$|[^0-9])`, 'i'),
    new RegExp(`["']?(?:status|statusCode|status_code|httpStatus|http_status|code|error_code|errorCode)["']?\\s*[:=]\\s*["']?${s}(?=$|[^0-9])`, 'i'),
    new RegExp(`^\\s*${s}(?:\\s*[:\\-–—]|\\s+(?:Bad|Unauthorized|Payment|Forbidden|Not|Unprocessable|Too|Rate|Internal|Service|Gateway|Overloaded)|$)`, 'i'),
  ];
  return anchored.some((re) => re.test(text));
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = readString(value);
    if (text) return text;
  }
  return undefined;
}

function extractStructuredErrorFields(errObj: Record<string, unknown> | undefined): {
  status?: number;
  errorType?: string;
  message?: string;
} {
  if (!errObj) return {};
  const nested = asRecord(errObj.error);
  return {
    status: readSafeHttpErrorStatus(errObj) ?? readSafeHttpErrorStatus(nested),
    errorType: firstString(nested?.type, errObj.type, nested?.code, errObj.code),
    message: firstString(nested?.message, errObj.message, errObj.detail, errObj.details),
  };
}

function extractErrorsArrayInfo(rawErrors: unknown): {
  text?: string;
  status?: number;
  errorType?: string;
} {
  if (!Array.isArray(rawErrors)) return {};
  const parts: string[] = [];
  let status: number | undefined;
  let errorType: string | undefined;
  for (const item of rawErrors) {
    if (typeof item === 'string') {
      const text = readString(item);
      if (text) parts.push(text);
      continue;
    }
    const objFields = extractStructuredErrorFields(asRecord(item));
    status ??= objFields.status;
    errorType ||= objFields.errorType;
    if (objFields.message) parts.push(objFields.message);
  }
  return {
    text: parts.length > 0 ? parts.join('; ') : undefined,
    status,
    errorType,
  };
}

export function extractTurnError(frame: Record<string, unknown>): { code: string; message: string } {
  const errObj = asRecord(frame.error);
  const errFields = extractStructuredErrorFields(errObj);
  const errsInfo = extractErrorsArrayInfo(frame.errors);
  const status = readSafeHttpErrorStatus(frame) ?? errFields.status ?? errsInfo.status;
  const rawType = firstString(frame.error_type, frame.errorType, errFields.errorType, errsInfo.errorType);
  const rawCode = firstString(frame.subtype, frame.error_code, frame.errorCode, errFields.errorType)
    ?? (status !== undefined ? `HTTP_${status}` : 'TURN_ERROR');
  const rawMessage = firstString(frame.result, frame.error, errFields.message, errsInfo.text, frame.message) ?? 'Claude Code turn failed';
  return formatTurnError(rawCode, rawMessage, rawType, status);
}

function formatTurnError(rawCode: string, rawMessage: string, rawType?: string, status?: number) {
  const safeCode = redactClaudeErrorText(rawCode);
  const safeMessage = redactClaudeErrorText(rawMessage);
  const safeType = rawType ? redactClaudeErrorText(rawType) : undefined;
  const includeType = safeType && !safeMessage.includes(safeType) ? safeType : undefined;
  if (status !== undefined && !hasAnchoredHttpStatus(safeMessage, status)) {
    const prefix = includeType ? `HTTP ${status} (${includeType})` : `HTTP ${status}`;
    return { code: safeCode, message: `${prefix}: ${safeMessage}` };
  }
  if (includeType && includeType !== safeCode) {
    return { code: safeCode, message: `${includeType}: ${safeMessage}` };
  }
  return { code: safeCode, message: safeMessage };
}

export function resolveClaudePermissionMode(
  request: OpenPartnerSessionRequest,
): SessionPermissionMode | undefined {
  return request.permissionMode ?? request.artifact.manifest?.defaultPermissionMode;
}

export function resolveClaudePermissionPolicy(
  request: OpenPartnerSessionRequest,
  defaultPolicy?: PermissionPolicy,
): PermissionPolicy {
  const mode = resolveClaudePermissionMode(request);
  if (mode === 'bypass') return 'auto-allow';
  if (mode !== undefined) return 'ask';
  return request.permissionPolicy ?? defaultPolicy ?? 'ask';
}

export function buildClaudeFlagSettingsPatch(input: {
  nextUltracode: boolean;
  patch: SessionRuntimeConfigPatch;
}): Record<string, unknown> | undefined {
  const { nextUltracode, patch } = input;
  if (patch.ultracode === undefined && patch.effortLevel === undefined) {
    return undefined;
  }
  const flagSettings: Record<string, unknown> = {};
  if (patch.ultracode !== undefined) {
    flagSettings.ultracode = patch.ultracode;
  } else if (nextUltracode) {
    // CRITICAL SDK INVARIANT: updating effortLevel without ultracode resets ultracode to false!
    flagSettings.ultracode = true;
  }
  if (patch.effortLevel !== undefined) {
    flagSettings.effortLevel = clampEffortForClaude(patch.effortLevel);
  }
  return flagSettings;
}

export function buildClaudeToolCall(
  block: Record<string, unknown>,
  allowedServerNames: readonly string[],
): NormalizedToolCall {
  const toolCallId = readString(block.id) ?? randomUUID();
  const identity = parseClaudeToolIdentity(readString(block.name) ?? 'unknown', allowedServerNames);
  return {
    toolCallId,
    canonicalName: identity.canonicalName,
    kind: identity.kind,
    ...(identity.serverName ? { serverName: identity.serverName } : {}),
    toolName: identity.toolName,
    arguments: asRecord(block.input) ?? {},
    status: 'running',
  };
}

export function buildClaudeToolResultUpdate(
  block: Record<string, unknown>,
  existing: NormalizedToolCall,
  resultBucket?: McpToolResultBucket,
): NormalizedToolCall {
  let output = block.content;
  if (output === undefined && existing.kind === 'mcp' && existing.serverName && resultBucket) {
    output = resultBucket.consume(existing.serverName, existing.toolName, existing.arguments);
  }
  return {
    ...existing,
    status: block.is_error === true ? 'failed' : 'completed',
    ...(output !== undefined ? { output } : {}),
  };
}

const CHARTER_FILES = ['CLAUDE.md', 'AGENTS.md'] as const;
const MAX_CHARTER_BYTES = 16 * 1024;

function readBoundedTextFile(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const bytesToRead = Math.min(stat.size, maxBytes);
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (!content) return undefined;
    return stat.size > maxBytes ? `${content}\n...[truncated]` : content;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Ignore close errors. */ }
    }
  }
}

export function loadWorkspaceCharter(cwd: string): string | undefined {
  if (!cwd) return undefined;
  const sections: string[] = [];
  for (const fileName of CHARTER_FILES) {
    const content = readBoundedTextFile(path.join(cwd, fileName), MAX_CHARTER_BYTES);
    if (content) sections.push(`## ${fileName}\n${content}`);
  }
  if (sections.length === 0) return undefined;
  return `<workspace_charter>\n${sections.join('\n\n')}\n</workspace_charter>`;
}

const INTERACTIVE_QUESTION_TOOLS = new Set([
  'ask_question',
  'askuserquestion',
  'ask_user_question',
  'request_user_input',
]);

export function isInteractiveUserQuestionToolName(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (!lower) return false;
  const base = lower.startsWith('mcp__') ? lower.replace(/^mcp__.*?__/, '') : lower;
  return INTERACTIVE_QUESTION_TOOLS.has(base);
}

function parseQuestionOption(raw: unknown): PermissionQuestionOption | undefined {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label ? { label } : undefined;
  }
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const label = readString(obj.label) ?? readString(obj.title) ?? readString(obj.name) ?? readString(obj.value);
  if (!label) return undefined;
  const description = readString(obj.description) ?? readString(obj.desc);
  return description ? { label, description } : { label };
}

function parseQuestionOptionsList(rawOptions: unknown): PermissionQuestionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: PermissionQuestionOption[] = [];
  for (const item of rawOptions) {
    const parsed = parseQuestionOption(item);
    if (parsed) options.push(parsed);
  }
  return options;
}

function parseSingleQuestionItem(raw: unknown): PermissionQuestionItem | undefined {
  if (typeof raw === 'string') {
    const question = raw.trim();
    return question ? { question, options: [] } : undefined;
  }
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const question = firstString(obj.question, obj.prompt, obj.text, obj.title, obj.message);
  if (!question) return undefined;
  const header = readString(obj.header);
  const multi = obj.multiSelect ?? obj.multi_select ?? obj.allowMultiple;
  return {
    question,
    ...(header ? { header } : {}),
    options: parseQuestionOptionsList(obj.options),
    ...(typeof multi === 'boolean' ? { multiSelect: multi } : {}),
  };
}

export function extractStructuredPermissionQuestions(
  input: Record<string, unknown> | undefined,
): PermissionQuestionItem[] | undefined {
  if (!input) return undefined;
  const items: PermissionQuestionItem[] = [];
  if (Array.isArray(input.questions)) {
    for (const raw of input.questions) {
      const parsed = parseSingleQuestionItem(raw);
      if (parsed) items.push(parsed);
    }
  }
  if (items.length === 0) {
    const single = parseSingleQuestionItem(input);
    if (single) items.push(single);
  }
  return items.length > 0 ? items : undefined;
}

function customAnswerKey(input: Record<string, unknown>): string {
  return extractStructuredPermissionQuestions(input)?.[0]?.question ?? readString(input.question) ?? 'answer';
}

function cleanPermissionAnswers(answers?: Record<string, string>) {
  const cleanAnswers: Record<string, string> = {};
  if (answers) {
    for (const [key, val] of Object.entries(answers)) {
      if (typeof val === 'string' && val.trim().length > 0) cleanAnswers[key] = val.trim();
    }
  }
  return cleanAnswers;
}

export function mergePermissionAnswersIntoInput(
  originalInput: Record<string, unknown>,
  answers?: Record<string, string>,
  customText?: string,
): Record<string, unknown> {
  const cleanAnswers = cleanPermissionAnswers(answers);
  const trimmedCustom = readString(customText);
  const hasAnswers = Object.keys(cleanAnswers).length > 0;
  if (!hasAnswers && !trimmedCustom) return originalInput;
  const existingAnswers = asRecord(originalInput.answers);
  const nextAnswers = hasAnswers
    ? { ...existingAnswers, ...cleanAnswers }
    : { ...existingAnswers, [customAnswerKey(originalInput)]: trimmedCustom! };
  return {
    ...originalInput,
    answers: nextAnswers,
    ...(trimmedCustom && hasAnswers ? { customText: trimmedCustom } : {}),
  };
}

export function hasToolUseAfterIndex(content: readonly unknown[], index: number): boolean {
  for (let i = index + 1; i < content.length; i += 1) {
    if (asRecord(content[i])?.type === 'tool_use') return true;
  }
  return false;
}

export class ClaudeTurnTextTracker {
  readonly #results = new Set<string>();

  acceptsResult(frame: Record<string, unknown>, activeId: string): boolean {
    const id = readString(frame.turn_id) ?? readString(frame.turnId);
    if (id && id !== activeId) return false;
    const uuid = readString(frame.uuid);
    if (!uuid) return true;
    if (this.#results.has(uuid)) return false;
    this.#results.add(uuid);
    if (this.#results.size > 256) this.#results.delete(this.#results.values().next().value!);
    return true;
  }

  #segmentIndex = 0;
  #sawToolCall = false;
  #progressParts: string[] = [];
  #currentParts: string[] = [];

  reset(): void {
    this.#segmentIndex = 0;
    this.#sawToolCall = false;
    this.#progressParts = [];
    this.#currentParts = [];
  }

  recordText(delta: string): number {
    this.#currentParts.push(delta);
    return this.#segmentIndex;
  }

  recordToolCall(): void {
    this.#sawToolCall = true;
    if (this.#currentParts.length === 0) return;
    this.#progressParts.push(this.#currentParts.join(''));
    this.#currentParts = [];
    this.#segmentIndex += 1;
  }

  buildCompletionFields(): { progressText?: string; finalText?: string } {
    if (!this.#sawToolCall) return {};
    const progressText = this.#progressParts.join('');
    const finalText = this.#currentParts.join('');
    if (progressText.length > 0) return { progressText, finalText };
    return finalText.length > 0 ? { finalText } : {};
  }
}
