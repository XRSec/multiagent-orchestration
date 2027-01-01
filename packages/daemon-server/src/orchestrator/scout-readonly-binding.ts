/**
 * Purpose: Minimal-privilege read-only mbot-runtime CodemodeToolsApi builder and session binding helper for lo-scout child harnesses.
 * Context: Exposes only run_readonly_cmd and read-only Group Blackboard views while blocking writes, MCP calls, and child spawns.
 * Exports/Usage: Export isReadonlyScoutRun, buildScoutReadonlyToolsApi, attachScoutReadonlyBinding, maybeAttachScoutReadonlyBinding, releaseScoutReadonlyBinding.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ./runtime-mcp-host.ts, ./session-lease-helper.ts.
 */
import path from 'node:path';
import {
  createCodemodeBoardTools,
  createCodemodeControlTools,
  executeReadonlyCli,
  guardReadonlyCliInput,
  type BlackboardReader,
  type CodemodeToolsApi,
  type ReadonlyCliInput,
} from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact } from '@multiagent/agent-bridge/contracts';
import { normalizeRuntimeExtraDirs, type RuntimeMcpHost } from './runtime-mcp-host.ts';
import { injectRuntimeMcpGrant } from './session-lease-helper.ts';

export const SCOUT_READONLY_RUNTIME_NOTE =
  'Runtime note: `mbot-runtime` `mbot_codemode` provides `tools.run_readonly_cmd({ command, args })` for safe read-only inspection (`git status`, `find`, `rg --files`, `wc -l`, `node tools/mbot-task-reader/cli.mjs`). Always discover file paths first via `run_readonly_cmd` (e.g. `find` or `rg --files`) before reading files instead of guessing unverified paths.';

export interface BuildScoutReadonlyToolsApiOptions {
  readonly partnerId?: string;
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly extraDirs?: readonly string[];
  readonly conversationId: string;
  readonly blackboard: BlackboardReader;
}

export interface AttachScoutReadonlyBindingInput {
  readonly runtimeMcpHost: RuntimeMcpHost;
  readonly runId: string;
  readonly conversationId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly extraDirs?: readonly string[];
  readonly artifact: CompiledPartnerArtifact;
}

export interface AttachScoutReadonlyBindingResult {
  readonly artifact: CompiledPartnerArtifact;
  readonly token: string;
  readonly unbind: () => void;
}

function forbidScoutMethod(method: string): () => Promise<never> {
  return async () => {
    throw new Error(`[SCOUT_READONLY_FORBIDDEN] "${method}" is forbidden in read-only lo-scout runtime.`);
  };
}

function buildForbiddenScoutDispatchTools() {
  return {
    dispatch_job: forbidScoutMethod('dispatch_job'),
    manage_job: forbidScoutMethod('manage_job'),
    ask_lead: forbidScoutMethod('ask_lead'),
    reply_lead: forbidScoutMethod('reply_lead'),
    answer_worker: forbidScoutMethod('answer_worker'),
    acquire_verify_lock: forbidScoutMethod('acquire_verify_lock'),
    release_verify_lock: forbidScoutMethod('release_verify_lock'),
    list_peers: forbidScoutMethod('list_peers'),
    send_to_peer: forbidScoutMethod('send_to_peer'),
    dispatch_cross_conversation: forbidScoutMethod('dispatch_cross_conversation'),
  };
}

export function isReadonlyScoutRun(role?: string | null, agentName?: string | null): boolean {
  return role?.trim() === 'lo-scout' || agentName?.trim() === 'lo-scout';
}

function buildScoutReadonlyCliTool(options: BuildScoutReadonlyToolsApiOptions): CodemodeToolsApi['run_readonly_cmd'] {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const defaultCwd = options.cwd ? path.resolve(options.cwd) : workspaceRoot;
  const allowedRoots = normalizeRuntimeExtraDirs(options.extraDirs);
  return async (input) => {
    const safe = guardReadonlyCliInput(input) as unknown as ReadonlyCliInput;
    return executeReadonlyCli({
      command: safe.command,
      args: safe.args,
      cwd: safe.cwd?.trim() ? safe.cwd : defaultCwd,
      workspaceRoot,
      ...(allowedRoots.length > 0 ? { allowedRoots } : {}),
      timeoutMs: safe.timeoutMs,
    });
  };
}

export function buildScoutReadonlyToolsApi(options: BuildScoutReadonlyToolsApiOptions): CodemodeToolsApi {
  const boardTools = createCodemodeBoardTools(options.conversationId, options.blackboard);
  return {
    run_readonly_cmd: buildScoutReadonlyCliTool(options),
    board_read: (input) => boardTools.board_read(input),
    board_digests: (input) => boardTools.board_digests(input),
    board_page: (input) => boardTools.board_page(input),
    board_search: (input) => boardTools.board_search(input),
    board_raw: (input) => boardTools.board_raw(input),
    peer_activity: (input) => boardTools.peer_activity(input),
    board_affairs_patch: forbidScoutMethod('board_affairs_patch'),
    board_digest_upsert: forbidScoutMethod('board_digest_upsert'),
    board_digest_patch: forbidScoutMethod('board_digest_patch'),
    board_compact: forbidScoutMethod('board_compact'),
    workflow_activate: forbidScoutMethod('workflow_activate'),
    workflow_advance: forbidScoutMethod('workflow_advance'),
    workflow_control: forbidScoutMethod('workflow_control'),
    spawn_harness: forbidScoutMethod('spawn_harness'),
    wait_harness: forbidScoutMethod('wait_harness'),
    list_harnesses: forbidScoutMethod('list_harnesses'),
    read_harness: forbidScoutMethod('read_harness'),
    message_harness: forbidScoutMethod('message_harness'),
    steer_harness: forbidScoutMethod('steer_harness'),
    abort_harness: forbidScoutMethod('abort_harness'),
    list_skills: forbidScoutMethod('list_skills'),
    load_skill: forbidScoutMethod('load_skill'),
    read_skill: forbidScoutMethod('read_skill'),
    search_tools: forbidScoutMethod('search_tools'),
    describe_namespace: forbidScoutMethod('describe_namespace'),
    call_mcp: forbidScoutMethod('call_mcp'),
    ...buildForbiddenScoutDispatchTools(),
    ...createCodemodeControlTools({
      partnerId: options.partnerId ?? 'lo-scout',
      isManagedChild: true,
    }),
  };
}

function appendScoutRuntimeNote(artifact: CompiledPartnerArtifact): CompiledPartnerArtifact {
  const existing = artifact.subagentSpec.systemPrompt.trim();
  if (existing.includes(SCOUT_READONLY_RUNTIME_NOTE)) {
    return artifact;
  }
  const nextPrompt = existing ? `${existing}\n\n${SCOUT_READONLY_RUNTIME_NOTE}` : SCOUT_READONLY_RUNTIME_NOTE;
  return {
    ...artifact,
    subagentSpec: {
      ...artifact.subagentSpec,
      systemPrompt: nextPrompt,
    },
  };
}

export async function attachScoutReadonlyBinding(
  input: AttachScoutReadonlyBindingInput,
): Promise<AttachScoutReadonlyBindingResult> {
  const toolsApi = buildScoutReadonlyToolsApi({
    partnerId: input.artifact.partnerId,
    workspaceRoot: input.workspaceRoot,
    cwd: input.cwd,
    extraDirs: input.extraDirs,
    conversationId: input.conversationId,
    blackboard: input.runtimeMcpHost.blackboard,
  });
  const { token, grant } = await input.runtimeMcpHost.bindScopedSession({
    sessionKey: `scout:${input.runId}`,
    toolsApi,
  });
  const withGrant = injectRuntimeMcpGrant(input.artifact, grant);
  const augmented = appendScoutRuntimeNote(withGrant);
  let unbound = false;
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    input.runtimeMcpHost.unbindScopedSession(token);
  };
  return { artifact: augmented, token, unbind };
}

export async function maybeAttachScoutReadonlyBinding(input: {
  readonly runtimeMcpHost?: RuntimeMcpHost;
  readonly runId: string;
  readonly role: string;
  readonly agentName?: string;
  readonly conversationId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly extraDirs?: readonly string[];
  readonly artifact: CompiledPartnerArtifact;
  readonly unbindRegistry: Map<string, () => void>;
}): Promise<CompiledPartnerArtifact> {
  if (!input.runtimeMcpHost || !isReadonlyScoutRun(input.role, input.agentName)) {
    return input.artifact;
  }
  const bound = await attachScoutReadonlyBinding({
    runtimeMcpHost: input.runtimeMcpHost,
    runId: input.runId,
    conversationId: input.conversationId,
    workspaceRoot: input.workspaceRoot,
    cwd: input.cwd,
    extraDirs: input.extraDirs,
    artifact: input.artifact,
  });
  input.unbindRegistry.set(input.runId, bound.unbind);
  return bound.artifact;
}

export function releaseScoutReadonlyBinding(
  unbindRegistry: Map<string, () => void>,
  runId: string,
): void {
  const unbind = unbindRegistry.get(runId);
  if (!unbind) return;
  unbindRegistry.delete(runId);
  try {
    unbind();
  } catch {
    // Isolate scoped unbind errors during cleanup.
  }
}
