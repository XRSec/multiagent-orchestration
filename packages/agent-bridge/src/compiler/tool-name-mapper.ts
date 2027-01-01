/**
 * Purpose: Deterministic bidirectional native tool name mapper between AGY and Claude Code harnesses.
 * Context: Prevents cross-harness tool drift when compiling Folder-per-Partner manifests and grants Skill on Claude.
 * Exports/Usage: Export mapNativeToolName, mapNativeToolsForHarness, and MapNativeToolsOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import type { HarnessId } from '../contracts.ts';

export interface MapNativeToolsOptions {
  hasGrantedSkills?: boolean;
}

const AGY_TO_CLAUDE_TOOL_MAP: Record<string, string | readonly string[]> = {
  read_file: 'Read',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  run_command: 'Bash',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
  fetch_url: 'WebFetch',
  ask_question: 'AskUserQuestion',
  update_focus: [],
  update_steps: 'TodoWrite',
  enter_plan_mode: 'EnterPlanMode',
  exit_plan_mode: 'ExitPlanMode',
  define_subagent: 'Agent',
  invoke_subagent: 'Agent',
  send_message: 'SendMessage',
  manage_subagents: ['ListAgents', 'TaskStop'],
  run_workflow: [],
  Workflow: [],
};

const CLAUDE_TO_AGY_TOOL_MAP: Record<string, string | readonly string[]> = {
  Read: 'read_file',
  Grep: 'grep_search',
  Glob: 'find_by_name',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  Write: 'write_file',
  Bash: 'run_command',
  WebSearch: 'search_web',
  WebFetch: 'read_url_content',
  AskUserQuestion: 'ask_question',
  TodoWrite: 'update_steps',
  EnterPlanMode: 'enter_plan_mode',
  ExitPlanMode: 'exit_plan_mode',
  Agent: 'invoke_subagent',
  Task: 'invoke_subagent',
  SendMessage: 'send_message',
  ListAgents: 'manage_subagents',
  TaskStop: 'manage_subagents',
  LSP: [],
  NotebookEdit: [],
  ToolSearch: [],
};

const CLAUDE_ORCHESTRATION_DEFERRED_TOOLS = new Set([
  'Agent',
  'SendMessage',
  'ListAgents',
  'TaskStop',
  'AskUserQuestion',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
]);

function expandNativeToolName(toolName: string, harness: HarnessId): readonly string[] {
  const trimmed = toolName.trim();
  if (!trimmed) {
    return [];
  }
  const table = harness === 'claude-code' ? AGY_TO_CLAUDE_TOOL_MAP : CLAUDE_TO_AGY_TOOL_MAP;
  const mapped = table[trimmed];
  if (mapped === undefined) {
    return [trimmed];
  }
  return typeof mapped === 'string' ? [mapped] : mapped;
}

export function mapNativeToolName(toolName: string, harness: HarnessId): string {
  const trimmed = toolName.trim();
  if (!trimmed) {
    return trimmed;
  }
  const expanded = expandNativeToolName(trimmed, harness);
  return expanded[0] ?? '';
}

export function mapNativeToolsForHarness(
  rawTools: readonly string[],
  harness: HarnessId,
  options: MapNativeToolsOptions = {},
): string[] {
  const mapped: string[] = [];
  const seen = new Set<string>();

  for (const rawTool of rawTools) {
    for (const normalized of expandNativeToolName(rawTool, harness)) {
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        mapped.push(normalized);
      }
    }
  }

  if (harness === 'claude-code' && options.hasGrantedSkills === true && !seen.has('Skill')) {
    seen.add('Skill');
    mapped.push('Skill');
  }

  if (
    harness === 'claude-code' &&
    mapped.some((tool) => CLAUDE_ORCHESTRATION_DEFERRED_TOOLS.has(tool)) &&
    !seen.has('ToolSearch')
  ) {
    seen.add('ToolSearch');
    mapped.push('ToolSearch');
  }

  return mapped;
}
