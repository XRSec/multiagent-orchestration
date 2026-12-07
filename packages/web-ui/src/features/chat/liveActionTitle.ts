/**
 * Purpose: Pure Claude Code-style live dynamic action title resolver for active tool calls and nested subagents.
 * Context: Computes real-time "Verb target…" titles while tools run so ExecutionChainFold and task indicators settle cleanly once done.
 * Exports/Usage: Export resolveLiveActionTitle from './liveActionTitle.ts' (re-exported by './trajectoryModel.ts').
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true) and ../../types/index.ts.
 */
import type { HistoricalToolCall, NormalizedToolCall, SubagentChildToolCall } from '../../types/index.ts';

const COMMAND_NAMES = new Set([
  'run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal',
]);
const READ_NAMES = new Set(['read_file', 'view_file', 'read', 'cat', 'open_file', 'read_resource']);
const EDIT_NAMES = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'edit', 'write', 'patch', 'apply_patch',
]);
const SEARCH_NAMES = new Set([
  'grep_search', 'find_by_name', 'list_dir', 'search', 'glob', 'rg', 'search_web', 'read_url_content',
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

function extractBasename(filePath: string): string {
  if (!filePath) return '';
  const cleaned = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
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

function extractCliRoleLabel(call: NormalizedToolCall | SubagentChildToolCall): string | null {
  const key = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const canon = call.canonicalName.trim().toLowerCase();
  if (!COMMAND_NAMES.has(key) && !COMMAND_NAMES.has(canon)) return null;
  const cmd = pickArg(call.arguments, ['CommandLine', 'command', 'cmd', 'script']);
  const match = cmd ? CLI_SUBAGENT_CMD_RE.exec(cmd) : null;
  if (!match) return null;
  const fileLabel = match[2]
    ? extractBasename(match[2].replace(/^['"]|['"]$/g, '')).replace(/\.(md|txt)$/i, '')
    : '';
  return match[1] || fileLabel || (match[3] ? 'claude-resume' : 'claude-cli');
}

function resolveMcpDisplayLabel(call: NormalizedToolCall | SubagentChildToolCall): string | null {
  if (call.kind !== 'mcp' && !call.canonicalName.startsWith('mcp__') && !call.canonicalName.startsWith('mcp:')) {
    return null;
  }
  if (call.serverName) return `${call.serverName} · ${call.toolName || call.canonicalName}`;
  if (call.canonicalName.startsWith('mcp__')) {
    const parts = call.canonicalName.slice(5).split('__');
    if (parts.length >= 2) return `${parts[0]} · ${parts.slice(1).join('__')}`;
  }
  if (call.canonicalName.startsWith('mcp:')) {
    const parts = call.canonicalName.slice(4).split(':');
    if (parts.length >= 2 && parts[0]) return `${parts[0]} · ${parts.slice(1).join(':')}`;
  }
  return call.toolName || call.canonicalName;
}

function resolveSubagentLiveTitle(call: NormalizedToolCall | SubagentChildToolCall, depth: number): string | null {
  const sub = (call as HistoricalToolCall).subagent;
  const key = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const canon = call.canonicalName.trim().toLowerCase();
  const cliRole = extractCliRoleLabel(call);
  const isSubagent = sub !== undefined || SUBAGENT_NAMES.has(key) || SUBAGENT_NAMES.has(canon) || cliRole !== null;
  if (!isSubagent) return null;

  const roleLabel =
    sub?.subagentType || cliRole || pickArg(call.arguments, SUBAGENT_ROLE_KEYS) || call.toolName || call.canonicalName || 'subagent';
  if (sub?.toolCalls && sub.toolCalls.length > 0 && depth < MAX_SUBAGENT_TITLE_DEPTH) {
    const childLive = resolveLiveActionAtDepth(sub.toolCalls, depth + 1);
    if (childLive) return `${roleLabel} · ${childLive}`;
  }
  return `Working with ${roleLabel}…`;
}

function formatSearchTarget(args: Record<string, unknown>): string {
  const query = pickArg(args, ['Query', 'query', 'Pattern', 'pattern']);
  if (query) return clampSingleLine(query, 34);
  const rawPath = pickArg(args, ['SearchPath', 'path', 'Directory', 'SearchDirectory', 'dir']);
  if (!rawPath) return '';
  const base = rawPath.includes('/') || rawPath.includes('\\') ? extractBasename(rawPath) : rawPath;
  return clampSingleLine(base || rawPath, 34);
}

function formatStepLiveTitle(call: NormalizedToolCall | SubagentChildToolCall): string {
  const mcpLabel = resolveMcpDisplayLabel(call);
  if (mcpLabel) return `Calling ${clampSingleLine(mcpLabel, 40)}…`;

  const key = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const args = call.arguments;
  if (READ_NAMES.has(key)) {
    const base = extractBasename(pickArg(args, PATH_ARG_KEYS));
    return base ? `Reading ${base}…` : 'Reading file…';
  }
  if (EDIT_NAMES.has(key)) {
    const base = extractBasename(pickArg(args, PATH_ARG_KEYS));
    return base ? `Editing ${base}…` : 'Editing file…';
  }
  if (COMMAND_NAMES.has(key)) {
    const cmd = clampSingleLine(pickArg(args, ['CommandLine', 'command', 'cmd', 'script']), 36);
    return cmd ? `Running ${cmd}…` : 'Running command…';
  }
  if (SEARCH_NAMES.has(key)) {
    const target = formatSearchTarget(args);
    return target ? `Searching ${target}…` : 'Searching workspace…';
  }
  if (PLAN_NAMES.has(key)) return 'Updating steps…';

  const label = clampSingleLine(call.toolName || call.canonicalName || 'tool', 36);
  return `Running ${label}…`;
}

function resolveLiveActionAtDepth(
  calls: readonly (NormalizedToolCall | SubagentChildToolCall)[],
  depth: number,
): string | null {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (!call || !isCallActive(call)) continue;
    return resolveSubagentLiveTitle(call, depth) ?? formatStepLiveTitle(call);
  }
  return null;
}

export function resolveLiveActionTitle(calls: readonly NormalizedToolCall[]): string | null {
  if (calls.length === 0) return null;
  return resolveLiveActionAtDepth(calls, 0);
}
