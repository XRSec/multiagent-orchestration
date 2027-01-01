/**
 * Purpose: Pure Claude Code-style live dynamic action title resolver for active tool calls and nested subagents.
 * Context: Computes real-time "Verb target…" titles while tools run so ExecutionChainFold and task indicators settle cleanly once done.
 * Exports/Usage: Export resolveLiveActionTitle from './liveActionTitle.ts' (re-exported by './trajectoryModel.ts').
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { HistoricalToolCall, NormalizedToolCall, SubagentChildToolCall } from '../../types/index.ts';
import { extractToolSemanticSummary } from './stepChecklistModel.ts';
import { extractBasename } from './trajectoryModel.ts';

const COMMAND_NAMES = new Set([
  'run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal',
]);
const READ_NAMES = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'read', 'cat', 'open_file', 'read_resource']);
const EDIT_NAMES = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'replace', 'replace_match', 'insert', 'edit', 'write', 'patch', 'apply_patch',
]);
const SEARCH_NAMES = new Set([
  'grep_search', 'ffgrep', 'find_by_name', 'fffind', 'list_dir', 'search', 'glob', 'rg', 'search_web', 'read_url_content',
]);
const PLAN_NAMES = new Set(['update_steps', 'update_focus', 'todowrite', 'todo_write']);
const SUBAGENT_NAMES = new Set([
  'invoke_subagent', 'define_subagent', 'swarm', 'send_message', 'agent', 'task', 'browser', 'browser_subagent',
]);

const SUBAGENT_ROLE_KEYS = [
  'Role', 'TypeName', 'AgentName', 'agentName', 'Name', 'name', 'partnerId', 'recipient', 'to', 'role', 'subagent_type',
] as const;
const PATH_ARG_KEYS = ['Path', 'path', 'TargetFile', 'file_path', 'filePath', 'AbsolutePath', 'file', 'uri'] as const;
const CLI_SUBAGENT_CMD_RE =
  /\bclaude\b[\s\S]*?(?:--agent\s+['"]?([\w-]+)['"]?|--system-prompt-file\s+('[^']+'|"[^"]+"|\S+)|--resume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?)/i;

const MAX_SUBAGENT_TITLE_DEPTH = 8;

function pickArg(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function clampSingleLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (!single) return '';
  return single.length <= maxLen ? single : single.slice(0, maxLen).trimEnd();
}

function isCallActive(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  const status = (call as HistoricalToolCall).subagent?.status ?? call.status;
  return status === 'running' || status === 'pending';
}

function isCommandCall(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  const key = (call.toolName || call.canonicalName).trim().toLowerCase();
  const canon = call.canonicalName.trim().toLowerCase();
  return COMMAND_NAMES.has(key) || COMMAND_NAMES.has(canon);
}

function extractCliRoleLabel(call: NormalizedToolCall | SubagentChildToolCall): string | null {
  if (!isCommandCall(call)) return null;
  const cmd = pickArg(call.arguments, ['CommandLine', 'command', 'cmd', 'script']);
  const match = cmd ? CLI_SUBAGENT_CMD_RE.exec(cmd) : null;
  if (!match) return null;
  if (match[1]) return match[1];
  if (match[2]) return extractBasename(match[2]).replace(/\.(md|txt)$/i, '');
  return match[3] ? 'claude-resume' : 'claude-cli';
}

function splitMcpCanonical(canonicalName: string, prefix: string, sep: string): string | null {
  if (!canonicalName.startsWith(prefix)) return null;
  const parts = canonicalName.slice(prefix.length).split(sep);
  if (parts.length < 2 || !parts[0]) return null;
  return `${parts[0]} · ${parts.slice(1).join(sep)}`;
}

function resolveMcpDisplayLabel(call: NormalizedToolCall | SubagentChildToolCall): string | null {
  const isMcp = call.kind === 'mcp' || call.canonicalName.startsWith('mcp__') || call.canonicalName.startsWith('mcp:');
  if (!isMcp) return null;
  if (call.serverName) return `${call.serverName} · ${call.toolName || call.canonicalName}`;
  return splitMcpCanonical(call.canonicalName, 'mcp__', '__')
    ?? splitMcpCanonical(call.canonicalName, 'mcp:', ':')
    ?? (call.toolName || call.canonicalName);
}

type ActionLocale = 'en' | 'zh' | 'active';
type ActionCallKind = 'mcp' | 'read' | 'edit' | 'command' | 'search' | 'plan' | 'other' | 'subagent';
type LiveActionLng = string;

const ZH_LOCALE_TAG = ['zh', 'CN'].join('-') as LiveActionLng;

function resolveLngOpt(locale: ActionLocale): { lng?: LiveActionLng } {
  if (locale === 'en') return { lng: 'en-US' };
  if (locale === 'zh') return { lng: ZH_LOCALE_TAG };
  return {};
}

function formatFileAction(opts: { lng?: LiveActionLng }, callKind: 'read' | 'edit', value: string): string {
  if (callKind === 'read') {
    return value ? i18n.t('chat:liveAction.read', { base: value, ...opts }) : i18n.t('chat:liveAction.readFallback', opts);
  }
  return value ? i18n.t('chat:liveAction.edit', { base: value, ...opts }) : i18n.t('chat:liveAction.editFallback', opts);
}

function formatExecOrSearchAction(opts: { lng?: LiveActionLng }, callKind: 'command' | 'search', value: string): string {
  if (callKind === 'command') {
    return value ? i18n.t('chat:liveAction.command', { cmd: value, ...opts }) : i18n.t('chat:liveAction.commandFallback', opts);
  }
  return value ? i18n.t('chat:liveAction.search', { target: value, ...opts }) : i18n.t('chat:liveAction.searchFallback', opts);
}

function formatActionLabel(locale: ActionLocale, callKind: ActionCallKind, value: string): string {
  const opts = resolveLngOpt(locale);
  switch (callKind) {
    case 'mcp': return i18n.t('chat:liveAction.mcp', { target: value, ...opts });
    case 'read':
    case 'edit': return formatFileAction(opts, callKind, value);
    case 'command':
    case 'search': return formatExecOrSearchAction(opts, callKind, value);
    case 'plan': return i18n.t('chat:liveAction.plan', opts);
    case 'other': return i18n.t('chat:liveAction.other', { label: value, ...opts });
    case 'subagent': return i18n.t('chat:liveAction.subagent', { role: value, ...opts });
  }
}

function normalizeCallKey(call: NormalizedToolCall | SubagentChildToolCall): string {
  return (call.toolName || call.canonicalName || '').trim().toLowerCase();
}

function resolveSubagentRole(call: NormalizedToolCall | SubagentChildToolCall, cliRole: string | null): string {
  const candidates = [
    (call as HistoricalToolCall).subagent?.subagentType,
    cliRole,
    pickArg(call.arguments, SUBAGENT_ROLE_KEYS),
    call.toolName,
    call.canonicalName,
  ];
  return candidates.find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? 'subagent';
}

function resolveSubagentLiveTitle(call: NormalizedToolCall | SubagentChildToolCall, depth: number, locale: ActionLocale): string | null {
  const sub = (call as HistoricalToolCall).subagent;
  const key = normalizeCallKey(call);
  const canon = call.canonicalName.trim().toLowerCase();
  const cliRole = extractCliRoleLabel(call);
  const isSubagent = sub !== undefined || SUBAGENT_NAMES.has(key) || SUBAGENT_NAMES.has(canon) || cliRole !== null;
  if (!isSubagent) return null;

  const roleLabel = resolveSubagentRole(call, cliRole);
  if (sub?.toolCalls?.length && depth < MAX_SUBAGENT_TITLE_DEPTH) {
    const childLive = resolveLiveActionAtDepth(sub.toolCalls, depth + 1, locale);
    if (childLive) return `${roleLabel} · ${childLive}`;
  }
  return formatActionLabel(locale, 'subagent', roleLabel);
}

function formatSearchTarget(args: Record<string, unknown>): string {
  const query = pickArg(args, ['Query', 'query', 'Pattern', 'pattern']);
  if (query) return clampSingleLine(query, 34);
  const rawPath = pickArg(args, ['SearchPath', 'path', 'Directory', 'SearchDirectory', 'dir']);
  if (!rawPath) return '';
  const base = extractBasename(rawPath);
  return clampSingleLine(base || rawPath, 34);
}

function formatStepLiveTitle(call: NormalizedToolCall | SubagentChildToolCall, locale: ActionLocale): string {
  const mcpLabel = resolveMcpDisplayLabel(call);
  if (mcpLabel) return formatActionLabel(locale, 'mcp', clampSingleLine(mcpLabel, 40));

  const key = normalizeCallKey(call);
  const args = call.arguments;
  if (READ_NAMES.has(key)) return formatActionLabel(locale, 'read', extractBasename(pickArg(args, PATH_ARG_KEYS)));
  if (EDIT_NAMES.has(key)) return formatActionLabel(locale, 'edit', extractBasename(pickArg(args, PATH_ARG_KEYS)));
  if (COMMAND_NAMES.has(key)) {
    const target = extractToolSemanticSummary(call) || pickArg(args, ['CommandLine', 'command', 'cmd', 'script']);
    return formatActionLabel(locale, 'command', clampSingleLine(target, 42));
  }
  if (SEARCH_NAMES.has(key)) return formatActionLabel(locale, 'search', formatSearchTarget(args));
  if (PLAN_NAMES.has(key)) return formatActionLabel(locale, 'plan', '');

  const fallback = call.toolName || call.canonicalName || 'tool';
  return formatActionLabel(locale, 'other', clampSingleLine(fallback, 36));
}

function resolveLiveActionAtDepth(
  calls: readonly (NormalizedToolCall | SubagentChildToolCall)[],
  depth: number,
  locale: ActionLocale,
): string | null {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (!call || !isCallActive(call)) continue;
    return resolveSubagentLiveTitle(call, depth, locale) ?? formatStepLiveTitle(call, locale);
  }
  return null;
}

export function resolveLiveActionTitle(calls: readonly NormalizedToolCall[]): string | null {
  if (calls.length === 0) return null;
  return resolveLiveActionAtDepth(calls, 0, 'en');
}

export function resolvePrimaryLiveActionZh(calls: readonly NormalizedToolCall[]): string | null {
  if (calls.length === 0) return null;
  return resolveLiveActionAtDepth(calls, 0, 'zh');
}

export function resolveLiveActionTitles(calls: readonly NormalizedToolCall[], locale: ActionLocale = 'active'): string[] {
  if (calls.length === 0) return [];
  const seen = new Set<string>();
  const titles: string[] = [];
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (!call || !isCallActive(call)) continue;
    const title = resolveSubagentLiveTitle(call, 0, locale) ?? formatStepLiveTitle(call, locale);
    if (seen.has(title)) continue;
    seen.add(title);
    titles.push(title);
  }
  return titles;
}

export function resolveLiveActionTitlesZh(calls: readonly NormalizedToolCall[]): string[] {
  return resolveLiveActionTitles(calls, 'zh');
}
