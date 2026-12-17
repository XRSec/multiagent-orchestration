/**
 * Purpose: Safe cross-session /chat/:convId deep-link extractor for tool results and dispatch cards.
 * Context: Aligns with Cindy #15026 and T111 workbench URL routing (/chat/:convId).
 * Exports/Usage: Export SessionDeepLinkChip, buildSessionDeepLinkHref, and extractSessionDeepLinks.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), zero DOM/React dependencies.
 */

import { i18n } from '../../i18n/index.ts';

export interface SessionDeepLinkChip { readonly conversationId: string; readonly label: string; readonly href: string; }
export interface ExtractSessionDeepLinksOptions { readonly excludeConversationId?: string; readonly maxChips?: number; }

const CONV_TOKEN_RE = /\b(conv_[A-Za-z0-9][A-Za-z0-9._-]{1,80})\b/g;
const CHAT_ROUTE_RE = /(?:^|[\s(["'`=]|https?:\/\/[^\s/]+)\/chat\/(conv_[A-Za-z0-9][A-Za-z0-9._~%:-]{1,100})(?=$|[\s)\]"'`,;?#])/g;
const CONV_ASSIGN_RE = /\b(?:conversationId|targetConversationId|conversation_id)\s*[:=]\s*["']?(conv_[A-Za-z0-9][A-Za-z0-9._:-]{1,80})["']?/g;
const SAFE_CONV_ID_RE = /^conv_[A-Za-z0-9][A-Za-z0-9._:-]{1,121}$/;
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|css|scss|less|json|md|html|svg|png|jpe?g|webp|gif|sh|py|rs|toml|ya?ml|lock|map|txt)$/i;
const CONV_FIELD_SET = new Set(['conversationId', 'targetConversationId', 'sessionConversationId', 'childConversationId', 'conversation_id']);
const BLOCKED_TOOLS = new Set([
  'read_file', 'view_file', 'edit_file', 'write_file', 'write_to_file', 'replace', 'replace_match', 'replace_file_content',
  'multi_replace_file_content', 'insert', 'grep_search', 'ffgrep', 'find_by_name', 'fffind', 'list_dir', 'run_command', 'bash', 'sh', 'shell', 'terminal', 'exec', 'execute_command',
]);
const ALLOWED_SESSION_TOOLS = new Set([
  'mbot_dispatch_conversation', 'dispatch_cross_conversation', 'send_to_peer', 'send_to_session', 'dispatch_job',
  'mbot_spawn_harness', 'spawn_harness', 'open_session', 'open_conversation', 'create_conversation', 'fork_conversation', 'send_message', 'invoke_subagent',
]);

function normalizeToolKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith('mcp__')) { const idx = lower.indexOf('__', 5); if (idx !== -1) return lower.slice(idx + 2); }
  if (lower.startsWith('mcp:')) { const idx = lower.indexOf(':', 4); if (idx !== -1) return lower.slice(idx + 1); }
  return lower.startsWith('tools.') ? lower.slice(6) : lower;
}

function isAllowedToolRecord(rec: Record<string, unknown>): boolean {
  const names = [rec.toolName, rec.canonicalName, rec.name, rec.tool].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(normalizeToolKey);
  if (names.length === 0) return true;
  if (names.some((n) => BLOCKED_TOOLS.has(n))) return false;
  return names.some((n) => ALLOWED_SESSION_TOOLS.has(n));
}

function safeDecode(raw: string): string { try { return decodeURIComponent(raw); } catch { return raw; } }

export function buildSessionDeepLinkHref(conversationId: string): string | null {
  if (typeof conversationId !== 'string') return null;
  const clean = conversationId.trim();
  if (!clean || clean.includes('..') || CODE_FILE_EXT_RE.test(clean) || !SAFE_CONV_ID_RE.test(clean)) return null;
  return `/chat/${encodeURIComponent(clean)}`;
}

function readTitleHint(rec: Record<string, unknown>): string {
  for (const key of ['conversationTitle', 'title', 'partnerId', 'targetPartnerId']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function formatChipLabel(conversationId: string, hint: string): string {
  const shortId = conversationId.length > 20 ? `${conversationId.slice(0, 16)}…` : conversationId;
  if (hint && hint !== conversationId) return `${hint.length > 28 ? `${hint.slice(0, 27)}…` : hint} (${shortId})`;
  return i18n.t('chat:deepLink.sessionChip', { id: shortId });
}

function addCandidate(collector: Map<string, string>, rawId: string, hint: string, excludeId?: string): void {
  const cleanId = rawId.trim();
  if (!cleanId || cleanId === excludeId || !buildSessionDeepLinkHref(cleanId)) return;
  if (!collector.has(cleanId) || (!collector.get(cleanId) && hint)) collector.set(cleanId, hint);
}

function collectFromText(text: string, hint: string, collector: Map<string, string>, excludeId?: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { collectFromUnknown(JSON.parse(trimmed) as unknown, hint, collector, excludeId, 0); } catch { /* regex fallback */ }
  }
  for (const m of trimmed.matchAll(CHAT_ROUTE_RE)) addCandidate(collector, safeDecode(m[1]), hint, excludeId);
  for (const m of trimmed.matchAll(CONV_ASSIGN_RE)) addCandidate(collector, m[1], hint, excludeId);
  for (const m of trimmed.matchAll(CONV_TOKEN_RE)) addCandidate(collector, m[1], hint, excludeId);
}

function resolveRecordHint(rec: Record<string, unknown>, inheritedHint: string): string {
  const direct = readTitleHint(rec);
  if (direct) return direct;
  const args = rec.arguments;
  const argHint = args && typeof args === 'object' && !Array.isArray(args) ? readTitleHint(args as Record<string, unknown>) : '';
  return argHint || inheritedHint;
}

function collectFromRecord(rec: Record<string, unknown>, inheritedHint: string, collector: Map<string, string>, excludeId: string | undefined, depth: number): void {
  if (!isAllowedToolRecord(rec)) return;
  const hint = resolveRecordHint(rec, inheritedHint);
  for (const [key, nested] of Object.entries(rec)) {
    if (CONV_FIELD_SET.has(key) && typeof nested === 'string') addCandidate(collector, nested, hint, excludeId);
    else if (!CONV_FIELD_SET.has(key)) collectFromUnknown(nested, hint, collector, excludeId, depth + 1);
  }
}

function collectFromUnknown(value: unknown, inheritedHint: string, collector: Map<string, string>, excludeId: string | undefined, depth: number): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'string') { collectFromText(value, inheritedHint, collector, excludeId); return; }
  if (Array.isArray(value)) { for (const item of value) collectFromUnknown(item, inheritedHint, collector, excludeId, depth + 1); return; }
  if (typeof value === 'object') collectFromRecord(value as Record<string, unknown>, inheritedHint, collector, excludeId, depth);
}

export function extractSessionDeepLinks(toolStepOrText: unknown, options?: ExtractSessionDeepLinksOptions): SessionDeepLinkChip[] {
  const excludeId = options?.excludeConversationId?.trim() || undefined;
  const maxChips = options?.maxChips ?? 6;
  const collector = new Map<string, string>();
  collectFromUnknown(toolStepOrText, '', collector, excludeId, 0);
  const chips: SessionDeepLinkChip[] = [];
  for (const [conversationId, hint] of collector.entries()) {
    const href = buildSessionDeepLinkHref(conversationId);
    if (!href) continue;
    chips.push({ conversationId, label: formatChipLabel(conversationId, hint), href });
    if (chips.length >= maxChips) break;
  }
  return chips;
}
