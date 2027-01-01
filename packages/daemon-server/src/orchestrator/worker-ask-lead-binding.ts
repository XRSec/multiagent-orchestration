/**
 * Purpose: Minimal-privilege worker-scoped mbot-runtime CodemodeToolsApi builder exposing ONLY tools.ask_lead and tools.reply_lead.
 * Context: Prevents dispatched child workers (e.g. lead-code) from invoking Lead orchestration, peer comms, blackboard writes, or settings tools.
 * Exports/Usage: Export WORKER_ASK_LEAD_FORBIDDEN_CODE, WORKER_ASK_LEAD_RUNTIME_NOTE, buildWorkerAskLeadToolsApi, attachWorkerAskLeadBinding, maybeAttachWorkerAskLeadBinding, attachManagedChildMcpBindings.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ./runtime-mcp-host.ts, ./scout-readonly-binding.ts, ./session-lease-helper.ts.
 */
import {
  createCodemodeDispatchTools,
  type AskLeadInput,
  type CodemodeToolsApi,
  type GroupDispatchToolBridge,
  type ReplyLeadInput,
} from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact } from '@multiagent/agent-bridge/contracts';
import type { RuntimeMcpHost } from './runtime-mcp-host.ts';
import { isReadonlyScoutRun, maybeAttachScoutReadonlyBinding } from './scout-readonly-binding.ts';
import { injectRuntimeMcpGrant } from './session-lease-helper.ts';

export const WORKER_ASK_LEAD_FORBIDDEN_CODE = '[WORKER_ASK_LEAD_ONLY_FORBIDDEN]';

export const WORKER_ASK_LEAD_RUNTIME_NOTE =
  'Runtime note: `mbot-runtime` `mbot_codemode` exposes ONLY `tools.ask_lead({ jobId, question, context?, options? })` and `tools.reply_lead({ jobId, summary, status?, touchedFiles? })` to escalate blockers, scope requests, or completion handoffs to your Group Lead.';

export interface WorkerAskLeadBridge {
  askLead(input: AskLeadInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  replyLead(input: ReplyLeadInput): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface WorkerAskLeadBridgeContext {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly dispatchJobId?: string;
}

export type WorkerAskLeadBridgeFactory = (ctx: WorkerAskLeadBridgeContext) => WorkerAskLeadBridge;

export interface BuildWorkerAskLeadToolsApiOptions {
  readonly partnerId?: string;
  readonly jobId?: string;
  readonly bridge: WorkerAskLeadBridge;
}

function forbidWorkerMethod(method: string): () => Promise<never> {
  return async () => {
    throw new Error(`${WORKER_ASK_LEAD_FORBIDDEN_CODE} "${method}" is forbidden in worker ask_lead-only runtime.`);
  };
}

const FORBIDDEN_WORKER_METHODS = [
  'list_skills', 'load_skill', 'read_skill', 'search_tools', 'describe_namespace', 'call_mcp',
  'board_read', 'board_affairs_patch', 'board_page', 'board_search', 'board_raw',
  'board_digests', 'board_digest_upsert', 'board_digest_patch', 'board_compact', 'peer_activity',
  'spawn_harness', 'wait_harness', 'list_harnesses', 'read_harness', 'message_harness', 'steer_harness', 'abort_harness',
  'mbot_list_partners', 'mbot_get_partner', 'mbot_upsert_partner', 'mbot_delete_partner',
  'mbot_get_settings', 'mbot_update_settings', 'mbot_list_smart_routes', 'mbot_dispatch_conversation',
  'mbot_get_status', 'mbot_get_workflow', 'mbot_upsert_workflow', 'mbot_delete_workflow',
  'workflow_activate', 'workflow_advance', 'workflow_control',
  'list_peers', 'send_to_peer', 'dispatch_cross_conversation',
  'run_readonly_cmd', 'describe_tools',
] as const;

function buildForbiddenWorkerMethods(): Record<string, () => Promise<never>> {
  const out: Record<string, () => Promise<never>> = {};
  for (const name of FORBIDDEN_WORKER_METHODS) {
    out[name] = forbidWorkerMethod(name);
  }
  return out;
}

export function buildWorkerAskLeadToolsApi(options: BuildWorkerAskLeadToolsApiOptions): CodemodeToolsApi {
  const defaultJobId = options.jobId?.trim() || undefined;
  const dispatchBridge: GroupDispatchToolBridge = {
    dispatchJob: forbidWorkerMethod('dispatch_job'),
    manageJob: forbidWorkerMethod('manage_job'),
    askLead: (input) => options.bridge.askLead(defaultJobId && !input.jobId ? { ...input, jobId: defaultJobId } : input),
    replyLead: (input) => options.bridge.replyLead(defaultJobId && !input.jobId ? { ...input, jobId: defaultJobId } : input),
    answerWorker: forbidWorkerMethod('answer_worker'),
    acquireVerifyLock: forbidWorkerMethod('acquire_verify_lock'),
    releaseVerifyLock: forbidWorkerMethod('release_verify_lock'),
  };
  const dispatchTools = createCodemodeDispatchTools(dispatchBridge);
  return {
    ...(buildForbiddenWorkerMethods() as unknown as CodemodeToolsApi),
    ...dispatchTools,
    dispatch_job: forbidWorkerMethod('dispatch_job'),
    manage_job: forbidWorkerMethod('manage_job'),
    answer_worker: forbidWorkerMethod('answer_worker'),
    acquire_verify_lock: forbidWorkerMethod('acquire_verify_lock'),
    release_verify_lock: forbidWorkerMethod('release_verify_lock'),
  };
}

function appendWorkerRuntimeNote(artifact: CompiledPartnerArtifact): CompiledPartnerArtifact {
  const existing = artifact.subagentSpec.systemPrompt.trim();
  if (existing.includes(WORKER_ASK_LEAD_RUNTIME_NOTE)) return artifact;
  const nextPrompt = existing ? `${existing}\n\n${WORKER_ASK_LEAD_RUNTIME_NOTE}` : WORKER_ASK_LEAD_RUNTIME_NOTE;
  return {
    ...artifact,
    subagentSpec: {
      ...artifact.subagentSpec,
      systemPrompt: nextPrompt,
    },
  };
}

export async function attachWorkerAskLeadBinding(input: {
  readonly runtimeMcpHost: RuntimeMcpHost;
  readonly runId: string;
  readonly dispatchJobId?: string;
  readonly artifact: CompiledPartnerArtifact;
  readonly bridge: WorkerAskLeadBridge;
}): Promise<{ readonly artifact: CompiledPartnerArtifact; readonly token: string; readonly unbind: () => void }> {
  const toolsApi = buildWorkerAskLeadToolsApi({
    partnerId: input.artifact.partnerId,
    jobId: input.dispatchJobId,
    bridge: input.bridge,
  });
  const { token, grant } = await input.runtimeMcpHost.bindScopedSession({
    sessionKey: `worker:${input.runId}`,
    toolsApi,
    skipDefaultControlTools: true,
  });
  const augmented = appendWorkerRuntimeNote(injectRuntimeMcpGrant(input.artifact, grant));
  let unbound = false;
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    input.runtimeMcpHost.unbindScopedSession(token);
  };
  return { artifact: augmented, token, unbind };
}

export async function maybeAttachWorkerAskLeadBinding(input: {
  readonly runtimeMcpHost?: RuntimeMcpHost;
  readonly runId: string;
  readonly role: string;
  readonly agentName?: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly dispatchJobId?: string;
  readonly artifact: CompiledPartnerArtifact;
  readonly bridgeFactory?: WorkerAskLeadBridgeFactory;
  readonly unbindRegistry: Map<string, () => void>;
}): Promise<CompiledPartnerArtifact> {
  if (!input.runtimeMcpHost || !input.bridgeFactory || isReadonlyScoutRun(input.role, input.agentName)) {
    return input.artifact;
  }
  if (!input.dispatchJobId && !input.conversationId) return input.artifact;
  const bridge = input.bridgeFactory({
    conversationId: input.conversationId,
    threadId: input.threadId ?? null,
    partnerId: input.role || input.artifact.partnerId,
    ...(input.dispatchJobId ? { dispatchJobId: input.dispatchJobId } : {}),
  });
  const bound = await attachWorkerAskLeadBinding({
    runtimeMcpHost: input.runtimeMcpHost,
    runId: input.runId,
    dispatchJobId: input.dispatchJobId,
    artifact: input.artifact,
    bridge,
  });
  input.unbindRegistry.set(input.runId, bound.unbind);
  return bound.artifact;
}

export async function attachManagedChildMcpBindings(input: {
  readonly runtimeMcpHost?: RuntimeMcpHost;
  readonly runId: string;
  readonly role: string;
  readonly agentName?: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly dispatchJobId?: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly extraDirs?: readonly string[];
  readonly artifact: CompiledPartnerArtifact;
  readonly bridgeFactory?: WorkerAskLeadBridgeFactory;
  readonly unbindRegistry: Map<string, () => void>;
}): Promise<CompiledPartnerArtifact> {
  const afterScout = await maybeAttachScoutReadonlyBinding({
    runtimeMcpHost: input.runtimeMcpHost,
    runId: input.runId,
    role: input.role,
    agentName: input.agentName,
    conversationId: input.conversationId,
    workspaceRoot: input.workspaceRoot,
    cwd: input.cwd,
    artifact: input.artifact,
    extraDirs: input.extraDirs,
    unbindRegistry: input.unbindRegistry,
  });
  return maybeAttachWorkerAskLeadBinding({
    runtimeMcpHost: input.runtimeMcpHost,
    runId: input.runId,
    role: input.role,
    agentName: input.agentName,
    conversationId: input.conversationId,
    threadId: input.threadId,
    dispatchJobId: input.dispatchJobId,
    artifact: afterScout,
    bridgeFactory: input.bridgeFactory,
    unbindRegistry: input.unbindRegistry,
  });
}
