/**
 * Purpose: Pure DOM-free state and parsing helpers for the Wave 2 Composer & Live Checklist module.
 * Context: Enables deterministic node --test unit verification without React or DOM globals.
 * Exports/Usage: Export extractMentionsFromText, buildLiveChecklistState, mention query helpers, and compatibility aliases.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../../types/index.ts.
 */
import {
  readConversationRuntime,
  toScopeKey,
  type ActivePartnerTurn,
  type ConversationRecord,
  type HarnessId,
  type MessageDeliveryMode,
  type MessageDispatchResult,
  type NormalizedToolCall,
  type PermissionMode,
  type RegisteredPartnerRecord,
  type ReplyQuoteTarget,
  type ScopeKey,
} from '../../types/index.ts';

export const MAX_CHECKLIST_ROWS = 7;

const MENTION_MATCH_RE = /(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})(?![a-zA-Z0-9_-])/g;

export type ChecklistRowStatus = 'completed' | 'running' | 'queued' | 'failed';

export interface ChecklistRow {
  id: string;
  partnerId: string;
  label: string;
  status: ChecklistRowStatus;
  detail?: string;
}

export interface LiveChecklistState {
  visible: boolean;
  completedSteps: number;
  totalSteps: number;
  queueDepth: number;
  rows: ChecklistRow[];
}

export interface MentionQueryMatch {
  query: string;
  triggerIndex: number;
}

export interface MentionCandidate {
  id: string;
  label: string;
  subtitle?: string;
  isAll?: boolean;
}

/** Builds deterministic draft/checklist scope key for main timeline or isolated thread drawer. */
export function buildDraftScopeKey(conversationId: string, threadId?: string | null): ScopeKey {
  return toScopeKey(conversationId, threadId ?? null);
}

function addUniqueMention(target: string[], seen: Set<string>, id: string): void {
  if (seen.has(id)) return;
  seen.add(id);
  target.push(id);
}

function isFenceStart(text: string, idx: number): boolean {
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t') && idx - i <= 4) i -= 1;
  return idx - 1 - i <= 3 && (i < 0 || text[i] === '\n');
}

function findFenceCloseEnd(text: string, bodyStart: number, ch: string, len: number, strictLine: boolean): number {
  const closeRe = strictLine ? new RegExp(`^[ \\t]{0,3}${ch}{${len},}[ \\t]*$`) : new RegExp(`^([ \\t]{0,3}${ch}{${len},})`);
  for (let pos = bodyStart; pos < text.length;) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    const match = closeRe.exec(text.slice(pos, end).replace(/\r$/, ''));
    if (match) return strictLine ? end : pos + match[1].length;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return -1;
}

function findInlineBacktickEnd(text: string, fromIdx: number, len: number): number {
  const nl = text.indexOf('\n', fromIdx);
  const limit = nl === -1 ? text.length : nl;
  for (let i = fromIdx; i < limit;) {
    if (text[i] !== '`') { i += 1; continue; }
    let run = 0;
    while (i + run < limit && text[i + run] === '`') run += 1;
    if (run === len) return i + run;
    i += run;
  }
  return -1;
}

function tryConsumeFencedCode(text: string, start: number, ch: string, len: number): number {
  const atStart = isFenceStart(text, start);
  if (len < 3 || (!atStart && ch !== '`')) return -1;
  const nl = text.indexOf('\n', start + len);
  const lineEnd = nl === -1 ? text.length : nl;
  if (text.slice(start + len, lineEnd).includes(ch)) return -1;
  const closeEnd = nl === -1 ? -1 : findFenceCloseEnd(text, nl + 1, ch, len, atStart);
  return closeEnd !== -1 ? closeEnd : atStart ? text.length : -1;
}

function stripCodeFromMarkdown(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch !== '`' && ch !== '~') { out += ch; i += 1; continue; }
    let len = 0;
    while (i + len < text.length && text[i + len] === ch) len += 1;
    const fenceEnd = tryConsumeFencedCode(text, i, ch, len);
    if (fenceEnd !== -1) { out += ' '; i = fenceEnd; continue; }
    const inlineEnd = ch === '`' ? findInlineBacktickEnd(text, i + len, len) : -1;
    if (inlineEnd !== -1) { out += ' '; i = inlineEnd; continue; }
    out += text.slice(i, i + len);
    i += len;
  }
  return out;
}

/** Extracts valid, deduplicated partner mentions from composer text in order of appearance. */
export function extractMentionsFromText(
  text: string,
  memberPartnerIds: readonly string[],
): string[] {
  if (!text || memberPartnerIds.length === 0) return [];
  const cleaned = stripCodeFromMarkdown(text);
  const memberSet = new Set(memberPartnerIds);
  const seen = new Set<string>();
  const mentions: string[] = [];
  MENTION_MATCH_RE.lastIndex = 0;

  for (const match of cleaned.matchAll(MENTION_MATCH_RE)) {
    const token = match[1];
    if (!token) continue;
    if (token === 'all' && !memberSet.has('all')) {
      for (const memberId of memberPartnerIds) addUniqueMention(mentions, seen, memberId);
      continue;
    }
    if (memberSet.has(token)) addUniqueMention(mentions, seen, token);
  }
  return mentions;
}

function mapToolStatusToRowStatus(status: NormalizedToolCall['status']): ChecklistRowStatus {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'running') return 'running';
  return 'queued';
}

function resolveToolRowDetail(call: NormalizedToolCall): string | undefined {
  if (call.serverName) return call.serverName;
  if (call.kind === 'mcp') return 'mcp';
  const pathArg = call.arguments.Path ?? call.arguments.path ?? call.arguments.file_path;
  if (typeof pathArg === 'string' && pathArg.trim().length > 0) {
    const parts = pathArg.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts[parts.length - 1] ?? undefined;
  }
  const agentArg = call.arguments.AgentName ?? call.arguments.Name ?? call.arguments.role;
  if (typeof agentArg === 'string' && agentArg.trim().length > 0) {
    return agentArg.trim();
  }
  return undefined;
}

function collectTurnChecklistRows(turn: ActivePartnerTurn): {
  rows: ChecklistRow[];
  completed: number;
  total: number;
} {
  const rows: ChecklistRow[] = [];
  let completed = 0;
  let total = 0;

  for (const callId of turn.toolCallOrder) {
    const call = turn.toolCalls[callId];
    if (!call) continue;
    const status = mapToolStatusToRowStatus(call.status);
    total += 1;
    if (status === 'completed') completed += 1;
    rows.push({
      id: `tool:${turn.turnId}:${call.toolCallId}`,
      partnerId: turn.partnerId,
      label: call.canonicalName || call.toolName,
      status,
      detail: resolveToolRowDetail(call),
    });
  }

  if (rows.length === 0) {
    const status: ChecklistRowStatus =
      turn.status === 'error' ? 'failed' : turn.status === 'completed' ? 'completed' : 'running';
    const label =
      turn.status === 'error'
        ? (turn.errorMessage ?? '执行出错')
        : turn.thinkingBuffer.length > 0 && turn.textBuffer.length === 0
          ? '正在思考推理…'
          : '正在生成回复…';
    total = 1;
    completed = status === 'completed' ? 1 : 0;
    rows.push({ id: `turn:${turn.turnId}:${turn.partnerId}`, partnerId: turn.partnerId, label, status });
  }

  return { rows, completed, total };
}

function collectQueuedChecklistRows(dispatches: readonly MessageDispatchResult[]): {
  rows: ChecklistRow[];
  queueDepth: number;
} {
  const byPartner = new Map<string, { depth: number; detail?: string }>();
  for (const dispatch of dispatches) {
    const rawDepth = dispatch.receipt?.queueDepth ?? 0;
    const depth = dispatch.action === 'queued' ? Math.max(rawDepth, 1) : rawDepth;
    if (depth <= 0) continue;
    const existing = byPartner.get(dispatch.partnerId);
    const detail = dispatch.receipt?.otherQueuedPreviews?.[0] ?? dispatch.receipt?.steerFallbackReason;
    if (!existing || depth > existing.depth) {
      byPartner.set(dispatch.partnerId, { depth, detail });
    }
  }

  let queueDepth = 0;
  const rows: ChecklistRow[] = [];
  for (const [partnerId, entry] of byPartner.entries()) {
    queueDepth += entry.depth;
    rows.push({
      id: `queued:${partnerId}`,
      partnerId,
      label: entry.depth > 1 ? `排队等待执行 (${entry.depth} 条)` : '排队等待执行',
      status: 'queued',
      detail: entry.detail,
    });
  }
  return { rows, queueDepth };
}

function capChecklistRows(rows: readonly ChecklistRow[], limit: number): ChecklistRow[] {
  if (rows.length <= limit) return [...rows];
  const activeIndices: number[] = [];
  const completedIndices: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].status === 'completed') completedIndices.push(i);
    else activeIndices.push(i);
  }

  const chosen = new Set<number>(activeIndices.slice(0, limit));
  const remaining = limit - chosen.size;
  if (remaining > 0) {
    for (const idx of completedIndices.slice(-remaining)) chosen.add(idx);
  }
  return Array.from(chosen)
    .sort((a, b) => a - b)
    .map((idx) => rows[idx]);
}

/** Builds live step & queue checklist summary capped to MAX_CHECKLIST_ROWS visible rows. */
export function buildLiveChecklistState(
  turns: readonly ActivePartnerTurn[],
  dispatches: readonly MessageDispatchResult[],
): LiveChecklistState {
  const allRows: ChecklistRow[] = [];
  let completedSteps = 0;
  let totalSteps = 0;

  for (const turn of turns) {
    const collected = collectTurnChecklistRows(turn);
    completedSteps += collected.completed;
    totalSteps += collected.total;
    allRows.push(...collected.rows);
  }

  const queued = collectQueuedChecklistRows(dispatches);
  allRows.push(...queued.rows);

  const hasRunningTurn = turns.some((turn) => turn.status === 'running');
  const visible = hasRunningTurn || queued.queueDepth > 0;
  return {
    visible,
    completedSteps,
    totalSteps,
    queueDepth: queued.queueDepth,
    rows: visible ? capChecklistRows(allRows, MAX_CHECKLIST_ROWS) : [],
  };
}

export const buildChecklistView = buildLiveChecklistState;

/** Detects an active `@query` token immediately preceding the caret if valid at a mention boundary. */
export function detectActiveMentionQuery(text: string, cursorPos: number): MentionQueryMatch | null {
  if (cursorPos < 1 || cursorPos > text.length) return null;
  let start = cursorPos - 1;
  while (start >= 0 && !/\s/.test(text[start]) && text[start] !== '@') {
    start -= 1;
  }
  if (start < 0 || text[start] !== '@') return null;
  if (start > 0 && /[a-zA-Z0-9._-]/.test(text[start - 1])) return null;
  const query = text.slice(start + 1, cursorPos);
  if (/[^a-zA-Z0-9_-]/.test(query)) return null;
  return { query, triggerIndex: start };
}

export const parseMentionQuery = detectActiveMentionQuery;

/** Filters mention picker candidates for the active query and appends @all hint in group chats. */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  includeAllOption: boolean,
): MentionCandidate[] {
  const normalized = query.trim().toLowerCase();
  const baseList: MentionCandidate[] = includeAllOption
    ? [...candidates, { id: 'all', label: '@all', subtitle: '通知当前会话全部成员', isAll: true }]
    : [...candidates];
  if (!normalized) return baseList;
  return baseList.filter(
    (item) =>
      item.id.toLowerCase().includes(normalized) ||
      item.label.toLowerCase().includes(normalized),
  );
}

/** Replaces an active `@query` span with `@mentionId ` and returns updated text and caret offset. */
export function insertMentionAtCursor(
  text: string,
  triggerIndex: number,
  cursorPos: number,
  mentionId: string,
): { nextText: string; nextCursorPos: number } {
  const prefix = text.slice(0, triggerIndex);
  const suffix = text.slice(cursorPos);
  const inserted = `@${mentionId} `;
  const normalizedSuffix = suffix.startsWith(' ') ? suffix.slice(1) : suffix;
  return {
    nextText: `${prefix}${inserted}${normalizedSuffix}`,
    nextCursorPos: prefix.length + inserted.length,
  };
}

export const insertMentionToken = insertMentionAtCursor;

/**
 * Inserts `@` or `/` at the current cursor position with mention-boundary whitespace safety.
 * For `@`, prepends a space when preceded by non-whitespace unless already ending with a valid active `@`.
 * For `/`, replaces whitespace-only drafts with `/` and avoids duplicating a leading `/` at index 1.
 */
export function insertTriggerTokenAtCursor(
  text: string,
  cursorPos: number,
  trigger: '@' | '/',
): { nextText: string; nextCursorPos: number } {
  const clampedPos = Math.max(0, Math.min(cursorPos, text.length));
  if (trigger === '/') {
    if (text.trim().length === 0) return { nextText: '/', nextCursorPos: 1 };
    if (text.startsWith('/') && clampedPos === 1) return { nextText: text, nextCursorPos: 1 };
  } else {
    const active = detectActiveMentionQuery(text, clampedPos);
    if (active && active.query === '') return { nextText: text, nextCursorPos: clampedPos };
  }
  const prefix = text.slice(0, clampedPos);
  const suffix = text.slice(clampedPos);
  const needsSpace = clampedPos > 0 && !/\s/.test(prefix[prefix.length - 1]);
  const inserted = needsSpace ? ` ${trigger}` : trigger;
  return {
    nextText: `${prefix}${inserted}${suffix}`,
    nextCursorPos: prefix.length + inserted.length,
  };
}

import { resolvePartnerDisplayName, type PartnerNameLike } from '../../utils/partnerDisplayName.ts';
export { filterVisibleComposerDispatches } from './composerDispatchFilter.ts';

/** Formats a concise receipt badge label for a sendMessage dispatch result. */
export function formatDispatchBadgeLabel(
  dispatch: MessageDispatchResult, partners?: readonly PartnerNameLike[]): string {
  const label = resolvePartnerDisplayName(dispatch.partnerId, partners);
  if (dispatch.action === 'queued') return `${label} · 排队中 (${Math.max(dispatch.receipt?.queueDepth ?? 1, 1)})`;
  if (dispatch.action === 'steered') return `${label} · 已插话`;
  if (dispatch.action === 'woken') return `${label} · 已唤醒`;
  return `${label} · 已跳过`;
}

/** Prepends a single-line markdown quote when a reply target is attached. */
export function buildQuotedContent(content: string, replyTarget: ReplyQuoteTarget | null, partners?: readonly PartnerNameLike[]): string {
  const trimmed = content.trim();
  if (!replyTarget || !trimmed) return trimmed;
  const senderLabel = replyTarget.senderKind === 'user' ? '用户' : resolvePartnerDisplayName(replyTarget.senderId, partners);
  const cleanExcerpt = replyTarget.excerpt.replace(/\s+/g, ' ').trim();
  return `> 回复 ${senderLabel}: ${cleanExcerpt}\n\n${trimmed}`;
}

export type SlashCommandId = 'compact' | 'learn' | 'export' | 'clear' | 'btw';

export interface SlashCommandItem {
  readonly id: SlashCommandId;
  readonly command: `/${SlashCommandId}`;
  readonly label: string;
  readonly description: string;
  readonly badge?: string;
}

export interface SlashQueryMatch {
  readonly query: string;
  readonly triggerIndex: 0;
}

export const COMPOSER_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { id: 'compact', command: '/compact', label: '/compact', description: '立即沉淀归档黑板', badge: '黑板' },
  { id: 'learn', command: '/learn', label: '/learn', description: '提取经验到黑板', badge: '黑板' },
  { id: 'export', command: '/export', label: '/export', description: '导出对话为 Markdown', badge: '导出' },
  { id: 'clear', command: '/clear', label: '/clear', description: '清空输入框', badge: '编辑' },
  { id: 'btw', command: '/btw', label: '/btw', description: '侧边追问（不污染主对话）', badge: '追问' },
];

export type ParsedBtwSlashSubmission =
  | { readonly matched: true; readonly question: string }
  | { readonly matched: false };

/** Matches `/btw` or `/btw <question>` (case-insensitive) for ephemeral side-question dispatch. */
export function parseBtwSlashSubmission(rawText: string): ParsedBtwSlashSubmission {
  const trimmed = rawText.trim();
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return { matched: false };
  return { matched: true, question: (match[1] ?? '').trim() };
}

/** Detects an active `/slash` query when `/` is at the very start of the composer input. */
export function detectActiveSlashQuery(text: string, cursorPos: number): SlashQueryMatch | null {
  if (!text.startsWith('/') || cursorPos < 1 || cursorPos > text.length) return null;
  const query = text.slice(1, cursorPos);
  if (/\s/.test(query)) return null;
  return { query, triggerIndex: 0 };
}

/** Filters available `/slash` commands by command id, slash label, or description. */
export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...commands];
  return commands.filter(
    (item) =>
      item.id.toLowerCase().includes(normalized) ||
      item.command.toLowerCase().includes(normalized) ||
      item.description.toLowerCase().includes(normalized),
  );
}

/** Returns engine-specific Steer capability hint for the send-button hover popover. */
export function getSteerModeHint(engine?: HarnessId): string {
  return engine === 'claude-code'
    ? '原生支持实时引导，直接注入当前生成'
    : '当前引擎不支持原生引导，将尝试插话或自动入队';
}

/** Resolves effective permission mode from conversation runtime override, lead partner default, or 'default'. */
export function resolveConversationPermissionMode(
  conversation: Pick<ConversationRecord, 'runtimeConfig' | 'modelOverride' | 'effortLevel' | 'ultracode' | 'permissionMode' | 'agentMode'> | undefined,
  leadPartner?: Pick<RegisteredPartnerRecord, 'defaultPermissionMode'> | undefined,
): PermissionMode {
  if (!conversation) return leadPartner?.defaultPermissionMode ?? 'default';
  return readConversationRuntime(conversation).permissionMode ?? leadPartner?.defaultPermissionMode ?? 'default';
}

/** Resolves effective lead harness for a conversation from runtimeConfig, lead member, or lead partner. */
export function resolveConversationLeadHarness(
  conversation: ConversationRecord | undefined,
  partners: readonly RegisteredPartnerRecord[],
): HarnessId {
  if (!conversation) return 'agy';
  const rtCfg = readConversationRuntime(conversation);
  const leadMember = conversation.members[0];
  const leadPartner = leadMember ? partners.find((p) => p.partnerId === leadMember.partnerId) : undefined;
  return rtCfg.harness ?? leadMember?.harness ?? leadPartner?.defaultHarness ?? 'agy';
}

/** Resolves Cindy send button aria-label and Enter key hint based on running state and delivery mode. */
export function resolveComposerSendCopy(
  isRunning: boolean,
  _canSend: boolean,
  deliveryMode: MessageDeliveryMode,
): { readonly sendLabel: string; readonly enterHint: string } {
  if (!isRunning) return { sendLabel: '发送消息', enterHint: 'Enter 发送' };
  if (deliveryMode === 'steer') {
    return { sendLabel: '引导/插话发送', enterHint: 'Enter 引导' };
  }
  return { sendLabel: '排入队列发送', enterHint: 'Enter 入队' };
}
