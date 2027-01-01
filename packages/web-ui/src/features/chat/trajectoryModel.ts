/**
 * Purpose: Pure DOM-free micro-trajectory grouping, historical extraction parity, and permission matching helpers.
 * Context: Consumed by chat timeline components and directly unit-tested under Node >= 22.18 type stripping.
 * Exports/Usage: Export buildTrajectoryGroups, summarizeStepGroup, describeSubagentCall, isSuppressedPartnerMessage, and formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import type { HistoricalToolCall, NormalizedToolCall, PermissionTicketRecord, SubagentTrajectory } from '../../types/index.ts';
import { resolveLiveActionTitle } from './liveActionTitle.ts';
import { extractToolSemanticSummary } from './stepChecklistModel.ts';
import { formatToolOutputPreview } from './trajectoryHelpers.ts';

export { resolveLiveActionTitle };
export {
  computeUnreadDividerMessageId,
  formatDurationMs,
  formatThoughtDuration,
  formatToolOutputPreview,
  formatTrajectoryUnavailableReason,
  formatWorkedSummaryLabel,
  hasTrajectoryContent,
  isSuppressedPartnerMessage,
  matchPermissionsToTurn,
  parseMessageTrajectoryMeta,
  resolveTrajectoryDurationMs,
} from './trajectoryHelpers.ts';

export type TrajectoryStepCategory =
  | 'define_subagent'
  | 'command'
  | 'read'
  | 'edit'
  | 'search'
  | 'plan'
  | 'mcp'
  | 'other';

export interface StepCallDetail {
  call: NormalizedToolCall;
  category: TrajectoryStepCategory;
  label: string;
  targetSnippet: string;
  semanticSummary?: string;
  isMcp: boolean;
  mcpLabel: string | null;
  isSubagent: boolean;
}

export interface SubagentCallSummary {
  roleLabel: string;
  modelLabel: string | null;
  status: NormalizedToolCall['status'];
  promptPreview: string;
  outputPreview: string;
  isDefine: boolean;
  durationMs?: number;
  subagent?: SubagentTrajectory;
  childToolCount: number;
}

export interface TrajectoryStepGroup {
  kind: 'steps';
  id: string;
  calls: NormalizedToolCall[];
  details: StepCallDetail[];
  summary: string;
  status: 'running' | 'failed' | 'completed';
  hasActive: boolean;
  hasFailure: boolean;
}

export interface TrajectorySubagentGroup {
  kind: 'subagents';
  id: string;
  calls: NormalizedToolCall[];
  status: 'running' | 'failed' | 'completed';
  hasActive: boolean;
  hasFailure: boolean;
}

export interface ExecutionChainSummary {
  label: string;
  liveLabel?: string | null;
  hasActive: boolean;
  hasFailure: boolean;
  stepCount: number;
  subagentCount: number;
}

export type TrajectoryGroup = TrajectoryStepGroup | TrajectorySubagentGroup;

const SUBAGENT_NAMES = new Set([
  'invoke_subagent', 'define_subagent', 'swarm', 'send_message', 'agent', 'task', 'browser', 'browser_subagent',
]);
const COMMAND_NAMES = new Set([
  'run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal',
]);
const READ_NAMES = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'read', 'cat', 'open_file', 'read_resource']);
const EDIT_NAMES = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'edit', 'write', 'patch', 'apply_patch',
]);
const SEARCH_NAMES = new Set([
  'grep_search', 'find_by_name', 'list_dir', 'search', 'glob', 'rg', 'search_web', 'read_url_content',
]);
const PLAN_NAMES = new Set(['update_steps', 'update_focus', 'todowrite', 'todo_write']);

const SUBAGENT_ROLE_KEYS = [
  'Role', 'TypeName', 'AgentName', 'agentName', 'Name', 'name', 'partnerId', 'recipient', 'to', 'role', 'subagent_type',
] as const;
const SUBAGENT_PROMPT_KEYS = [
  'Prompt', 'prompt', 'brief', 'Message', 'message', 'Description', 'description', 'Task', 'task', 'TaskName',
] as const;

function normalizeToolKey(call: NormalizedToolCall): string {
  return (call.toolName || call.canonicalName || '').trim().toLowerCase();
}

export function isDefineSubagentCall(call: NormalizedToolCall): boolean {
  const toolKey = normalizeToolKey(call);
  return toolKey === 'define_subagent' || call.canonicalName.trim().toLowerCase() === 'define_subagent';
}

const CLI_SUBAGENT_CMD_RE =
  /\bclaude\b[\s\S]*?(?:--agent\s+['"]?([\w-]+)['"]?|--system-prompt-file\s+('[^']+'|"[^"]+"|\S+)|--resume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?)/i;

function extractBriefLabelFromCmd(cmd: string): string {
  const obj = /JOB_ID\s*&\s*OBJECTIVE:\s*([^\r\n]+)/i.exec(cmd);
  if (obj?.[1]) return obj[1].replace(/\s*<\/task_brief>[\s\S]*$/i, '').trim();
  const round = /ROUND:\s*([^\r\n]+)/i.exec(cmd);
  if (round?.[1]) return `Warm Repair ${round[1].trim()}`;
  return '';
}

function resolveCliRoleLabel(match: RegExpExecArray): string {
  const fileLabel = match[2] ? extractBasename(match[2]).replace(/\.(md|txt)$/i, '') : '';
  return match[1] || fileLabel || (match[3] ? 'claude-resume' : 'claude-cli');
}

export function parseCliSubagentFromCommand(
  call: Pick<NormalizedToolCall, 'toolName' | 'canonicalName' | 'arguments'>,
): { roleLabel: string; modelLabel: string | null; description: string } | null {
  const key = normalizeToolKey(call as NormalizedToolCall);
  if (!COMMAND_NAMES.has(key) && !COMMAND_NAMES.has(call.canonicalName.trim().toLowerCase())) return null;
  const cmd = pickStringArg(call.arguments, ['CommandLine', 'command', 'cmd', 'script']);
  const match = cmd ? CLI_SUBAGENT_CMD_RE.exec(cmd) : null;
  if (!match) return null;
  const roleLabel = resolveCliRoleLabel(match);
  const modelMatch = /--model\s+['"]?([^\s'"]+)['"]?/.exec(cmd);
  const description = extractBriefLabelFromCmd(cmd) || pickStringArg(call.arguments, ['Description', 'description']) || roleLabel;
  return { roleLabel, modelLabel: modelMatch?.[1] ?? null, description };
}

export function isSubagentToolCall(call: NormalizedToolCall): boolean {
  if ((call as HistoricalToolCall).subagent !== undefined) return true;
  const toolKey = normalizeToolKey(call);
  if (SUBAGENT_NAMES.has(toolKey) || SUBAGENT_NAMES.has(call.canonicalName.trim().toLowerCase())) return true;
  return parseCliSubagentFromCommand(call) !== null;
}

export function extractVisibleSubagentCalls(calls: readonly NormalizedToolCall[]): NormalizedToolCall[] {
  return calls.filter((call) => isSubagentToolCall(call) && !isDefineSubagentCall(call));
}

function parseMcpLabel(call: NormalizedToolCall): string | null {
  if (call.kind !== 'mcp' && !call.canonicalName.startsWith('mcp__')) return null;
  if (call.serverName) return `${call.serverName} · ${call.toolName}`;
  if (call.canonicalName.startsWith('mcp__')) {
    const parts = call.canonicalName.slice(5).split('__');
    if (parts.length >= 2) return `${parts[0]} · ${parts.slice(1).join('__')}`;
  }
  return call.toolName || call.canonicalName;
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

export function stripSurroundingQuotes(raw: string): string {
  return raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

export function extractBasename(pathValue: string): string {
  const unquoted = stripSurroundingQuotes(pathValue);
  if (!unquoted) return '';
  const cleaned = unquoted.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  const base = idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
  return stripSurroundingQuotes(base);
}

function truncateText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= maxLen ? singleLine : `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatPlural(count: number, singular: string, plural: string): string {
  return count === 1 ? `1 ${singular}` : `${count} ${plural}`;
}

function extractPlanStepCount(call: NormalizedToolCall): number | null {
  const args = call.arguments;
  const rawSteps = Array.isArray(args.Steps)
    ? args.Steps
    : Array.isArray(args.steps)
      ? args.steps
      : Array.isArray(args.todos)
        ? args.todos
        : null;
  return rawSteps ? rawSteps.length : null;
}

function classifyStepCategory(call: NormalizedToolCall, isMcp: boolean): TrajectoryStepCategory {
  if (isMcp) return 'mcp';
  if (isDefineSubagentCall(call)) return 'define_subagent';
  const key = normalizeToolKey(call);
  if (COMMAND_NAMES.has(key)) return 'command';
  if (READ_NAMES.has(key)) return 'read';
  if (EDIT_NAMES.has(key)) return 'edit';
  if (SEARCH_NAMES.has(key)) return 'search';
  if (PLAN_NAMES.has(key)) return 'plan';
  return 'other';
}

function extractTargetSnippet(call: NormalizedToolCall, category: TrajectoryStepCategory): string {
  const args = call.arguments;
  if (category === 'define_subagent') {
    return stripSurroundingQuotes(pickStringArg(args, ['Name', 'name', 'Role', 'TypeName', 'AgentName']));
  }
  if (category === 'command') {
    return truncateText(pickStringArg(args, ['CommandLine', 'command', 'cmd', 'script']), 42);
  }
  if (category === 'read' || category === 'edit') {
    return extractBasename(pickStringArg(args, ['Path', 'path', 'TargetFile', 'target_file', 'file_path', 'filePath', 'AbsolutePath', 'file', 'uri', 'URI']));
  }
  if (category === 'search') {
    return truncateText(stripSurroundingQuotes(pickStringArg(args, ['Query', 'query', 'Pattern', 'pattern', 'SearchPath', 'path'])), 36);
  }
  if (category === 'plan') {
    const stepCount = extractPlanStepCount(call);
    if (stepCount !== null) return formatPlural(stepCount, 'step', 'steps');
    return truncateText(pickStringArg(args, ['focus', 'Focus', 'status']), 36);
  }
  return '';
}

export function describeStepCall(call: NormalizedToolCall): StepCallDetail {
  const isSubagent = isSubagentToolCall(call);
  const mcpLabel = parseMcpLabel(call);
  const isMcp = mcpLabel !== null;
  const category = classifyStepCategory(call, isMcp);
  const semanticSummary = extractToolSemanticSummary(call) || undefined;
  const targetSnippet = extractTargetSnippet(call, category);
  const baseLabel = mcpLabel ?? (call.toolName || call.canonicalName);
  const label = targetSnippet ? `${baseLabel} · ${targetSnippet}` : baseLabel;
  return { call, category, label, targetSnippet, ...(semanticSummary ? { semanticSummary } : {}), isMcp, mcpLabel, isSubagent };
}

function resolveSubagentDurationMs(subagent?: SubagentTrajectory): number | undefined {
  if (!subagent) return undefined;
  if (subagent.durationMs !== undefined && Number.isFinite(subagent.durationMs) && subagent.durationMs >= 0) {
    return subagent.durationMs;
  }
  if (subagent.startedAt && subagent.completedAt) {
    const startMs = Date.parse(subagent.startedAt);
    const endMs = Date.parse(subagent.completedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) return endMs - startMs;
  }
  return undefined;
}

export function describeSubagentCall(call: NormalizedToolCall | HistoricalToolCall): SubagentCallSummary {
  const args = call.arguments;
  const subagent = (call as HistoricalToolCall).subagent;
  const cli = parseCliSubagentFromCommand(call);
  const isDefine = isDefineSubagentCall(call);
  const argsRole = pickStringArg(args, SUBAGENT_ROLE_KEYS);
  const argsModel = pickStringArg(args, ['Model', 'model', 'modelTier']);
  const argsPrompt = pickStringArg(args, SUBAGENT_PROMPT_KEYS);
  const rawPrompt = subagent?.description || cli?.description || argsPrompt;
  const rawOutput = subagent?.finalOutput || call.output;
  const durationMs = resolveSubagentDurationMs(subagent);
  const childToolCount = subagent?.toolCalls?.length ?? 0;

  return {
    roleLabel: subagent?.subagentType || cli?.roleLabel || argsRole || call.toolName || call.canonicalName,
    modelLabel: subagent?.model || cli?.modelLabel || argsModel || null,
    status: subagent?.status || call.status,
    promptPreview: rawPrompt ? truncateText(rawPrompt, 140) : '',
    outputPreview: formatToolOutputPreview(rawOutput),
    isDefine,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(subagent ? { subagent } : {}),
    childToolCount,
  };
}

export function summarizeSubagentCluster(calls: readonly NormalizedToolCall[], hasActive: boolean): string {
  if (calls.length === 0) return '0 subagents';
  const defineCount = calls.filter(isDefineSubagentCall).length;
  const invokeCount = calls.length - defineCount;
  if (invokeCount === 0) return `${hasActive ? 'Defining' : 'Defined'} ${formatPlural(defineCount, 'subagent', 'subagents')}`;
  if (defineCount === 0) return `${hasActive ? 'Starting' : 'Started'} ${formatPlural(invokeCount, 'subagent', 'subagents')}`;
  const runVerb = hasActive ? 'Starting' : 'Started';
  return `Defined ${formatPlural(defineCount, 'subagent', 'subagents')} · ${runVerb} ${formatPlural(invokeCount, 'subagent', 'subagents')}`;
}

function buildPlanSummaryClause(calls: readonly NormalizedToolCall[], planCount: number): string {
  let latestStepCount: number | null = null;
  for (const call of calls) {
    const count = extractPlanStepCount(call);
    if (count !== null) latestStepCount = count;
  }
  if (latestStepCount !== null) return `updated ${formatPlural(latestStepCount, 'step', 'steps')}`;
  return planCount === 1 ? 'updated focus' : `updated focus (${planCount})`;
}

export function summarizeStepGroup(calls: readonly NormalizedToolCall[]): string {
  if (calls.length === 0) return 'No steps';
  const counts: Record<TrajectoryStepCategory, number> = {
    define_subagent: 0, command: 0, read: 0, edit: 0, search: 0, plan: 0, mcp: 0, other: 0,
  };
  const details = calls.map(describeStepCall);
  for (const detail of details) counts[detail.category] += 1;

  const clauses: string[] = [];
  if (counts.define_subagent > 0) clauses.push(`defined ${formatPlural(counts.define_subagent, 'subagent', 'subagents')}`);
  if (counts.command > 0) clauses.push(`ran ${formatPlural(counts.command, 'command', 'commands')}`);
  if (counts.read > 0) clauses.push(`read ${formatPlural(counts.read, 'file', 'files')}`);
  if (counts.edit > 0) clauses.push(`edited ${formatPlural(counts.edit, 'file', 'files')}`);
  if (counts.search > 0) clauses.push(formatPlural(counts.search, 'search', 'searches'));
  if (counts.plan > 0) clauses.push(buildPlanSummaryClause(calls, counts.plan));
  if (counts.mcp > 0) clauses.push(formatPlural(counts.mcp, 'MCP call', 'MCP calls'));
  if (counts.other > 0) clauses.push(formatPlural(counts.other, 'tool call', 'tool calls'));

  if (clauses.length === 0) return formatPlural(calls.length, 'step', 'steps');
  clauses[0] = clauses[0][0].toUpperCase() + clauses[0].slice(1);
  const base = clauses.join(', ');
  if (details.length === 1 && details[0].category !== 'plan' && details[0].targetSnippet) {
    return `${base} (${details[0].targetSnippet})`;
  }
  if (details.length === 1 && details[0].mcpLabel) return `${base} (${details[0].mcpLabel})`;
  return base;
}

function resolveEffectiveCallStatus(call: NormalizedToolCall): NormalizedToolCall['status'] {
  return (call as HistoricalToolCall).subagent?.status ?? call.status;
}

export function isSubagentGroupActive(calls: readonly NormalizedToolCall[]): boolean {
  return calls.some((c) => {
    const status = resolveEffectiveCallStatus(c);
    return status === 'pending' || status === 'running';
  });
}

export function hasSubagentGroupFailure(calls: readonly NormalizedToolCall[]): boolean {
  return calls.some((c) => resolveEffectiveCallStatus(c) === 'failed');
}

function aggregateGroupStatus(calls: readonly NormalizedToolCall[]): {
  status: 'running' | 'failed' | 'completed';
  hasActive: boolean;
  hasFailure: boolean;
} {
  const hasFailure = hasSubagentGroupFailure(calls);
  const hasActive = isSubagentGroupActive(calls);
  return { status: hasFailure ? 'failed' : hasActive ? 'running' : 'completed', hasActive, hasFailure };
}

function finalizeRun(kind: 'steps' | 'subagents', run: NormalizedToolCall[], index: number): TrajectoryGroup {
  const agg = aggregateGroupStatus(run);
  const id = `${kind}-${index}-${run[0].toolCallId}`;
  if (kind === 'subagents') return { kind: 'subagents', id, calls: run, ...agg };
  return { kind: 'steps', id, calls: run, details: run.map(describeStepCall), summary: summarizeStepGroup(run), ...agg };
}

export function buildTrajectoryGroups(calls: readonly NormalizedToolCall[]): TrajectoryGroup[] {
  const groups: TrajectoryGroup[] = [];
  let currentKind: 'steps' | 'subagents' | null = null;
  let currentRun: NormalizedToolCall[] = [];
  for (const call of calls) {
    const nextKind: 'steps' | 'subagents' = isSubagentToolCall(call) ? 'subagents' : 'steps';
    if (currentKind !== null && nextKind !== currentKind && currentRun.length > 0) {
      groups.push(finalizeRun(currentKind, currentRun, groups.length));
      currentRun = [];
    }
    currentKind = nextKind;
    currentRun.push(call);
  }
  if (currentKind !== null && currentRun.length > 0) groups.push(finalizeRun(currentKind, currentRun, groups.length));
  return groups;
}

export function summarizeExecutionChain(
  calls: readonly NormalizedToolCall[],
  options?: { fallbackLabel?: string },
): ExecutionChainSummary {
  if (calls.length === 0) {
    return {
      label: options?.fallbackLabel ?? 'Worked',
      liveLabel: null,
      hasActive: false,
      hasFailure: false,
      stepCount: 0,
      subagentCount: 0,
    };
  }
  const stepCalls: NormalizedToolCall[] = [];
  const subagentCalls: NormalizedToolCall[] = [];
  for (const call of calls) {
    if (isSubagentToolCall(call)) subagentCalls.push(call);
    else stepCalls.push(call);
  }
  const hasActive = isSubagentGroupActive(calls);
  const hasFailure = hasSubagentGroupFailure(calls);
  const liveLabel = hasActive ? resolveLiveActionTitle(calls) : null;
  let label: string;
  if (stepCalls.length > 0 && subagentCalls.length === 0) {
    label = summarizeStepGroup(stepCalls);
  } else if (stepCalls.length === 0) {
    label = summarizeSubagentCluster(subagentCalls, hasActive);
  } else {
    label = `${summarizeStepGroup(stepCalls)} · ${formatPlural(subagentCalls.length, 'subagent', 'subagents')}`;
  }
  return {
    label,
    liveLabel,
    hasActive,
    hasFailure,
    stepCount: stepCalls.length,
    subagentCount: subagentCalls.length,
  };
}

export function buildPendingTicketsSignature(byCallId: Record<string, readonly PermissionTicketRecord[]>): string {
  const ids: string[] = [];
  for (const list of Object.values(byCallId)) {
    for (const ticket of list) ids.push(ticket.requestId);
  }
  return ids.sort().join(',');
}
