/**
 * Purpose: Static MCP tool descriptors and executors for the external :4310/mcp JSON-RPC endpoint.
 * Context: Exposes 7 KV-cache-friendly tools delegating into DaemonServiceFacade with compact projection and prefix resolution.
 * Exports/Usage: Export MBOT_MCP_TOOLS and executeMbotMcpTool from './mbot-mcp-tools.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), zod, ../contracts.ts, ./mbot-mcp-projection.ts.
 */
import path from 'node:path';
import { z } from 'zod';
import { isMbotControlAuthorized } from '@multiagent/agent-bridge';
import { EffortLevelSchema, HarnessIdSchema } from '@multiagent/agent-bridge/contracts';
import { ManagedHarnessWakePolicySchema, NormalizedPermissionModeSchema } from '../contracts-managed-harness.ts';
import { projectBlackboardPayload } from '../blackboard/blackboard-projection.ts';
import {
  ConversationKindSchema, ConversationOriginSchema, DistillModeSchema, ManagedHarnessRunStatusSchema,
  MessageDeliveryModeSchema, TaskCallbackRequestSchema, type CallerIdentity, type DaemonServiceFacade,
} from '../contracts.ts';
import {
  projectCompactStatusOverview, projectConversationStatus, projectManagedRun,
  resolveConversationIdPrefix, resolveRunIdPrefix,
} from './mbot-mcp-projection.ts';
import { normalizeMcpToolArguments } from './mcp-json-args.ts';

export const MBOT_MCP_TOOLS = [
  {
    name: 'mbot_list_partners',
    description: 'List registered MBot partners with their default harness, model tier, and skills.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mbot_dispatch_conversation',
    description: 'Create or reuse an MBot conversation (supports conversationId short prefix; defaults to origin=mcp, distillMode=off) and dispatch a message.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' }, title: { type: 'string' }, cwd: { type: 'string' },
        kind: { type: 'string', enum: ['dm', 'group'] }, partnerId: { type: 'string' },
        partnerIds: { type: 'array', items: { type: 'string' } }, content: { type: 'string' },
        mentions: { type: 'array', items: { type: 'string' } }, harness: { type: 'string', enum: ['claude-code', 'agy'] },
        modelOverride: { type: 'string' }, effortLevel: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        permissionMode: { type: 'string', enum: ['default', 'accept-edits', 'acceptEdits', 'auto', 'bypass', 'bypassPermissions', 'plan'] },
        distillMode: { type: 'string', enum: ['auto', 'off'] }, deliveryMode: { type: 'string', enum: ['queue', 'steer'] },
        callback: {
          type: 'object',
          properties: {
            channel: { type: 'string' }, chatId: { type: 'string' }, accountIndex: { type: 'number' },
            label: { type: 'string' }, maxChars: { type: 'number' },
          },
          required: ['channel'],
          additionalProperties: false,
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'mbot_spawn_harness',
    description: 'Spawn a Broker-managed child harness run (claude-code or agy) with optional wait until completion.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' }, parentConversationId: { type: 'string' },
        harness: { type: 'string', enum: ['claude-code', 'agy'] }, agentName: { type: 'string' },
        systemPrompt: { type: 'string' }, role: { type: 'string' }, title: { type: 'string' }, cwd: { type: 'string' },
        model: { type: 'string' }, effort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        permissionMode: { type: 'string', enum: ['default', 'accept-edits', 'acceptEdits', 'auto', 'bypass', 'bypassPermissions', 'plan'] },
        affairKey: { type: 'string' }, waveId: { type: 'string' },
        wakePolicy: { type: 'string', enum: ['each', 'on_error_or_wave_idle', 'never'] },
        wait: { type: 'boolean' }, timeoutMs: { type: 'number' }, notifyOnComplete: { type: 'boolean' },
        callback: {
          type: 'object',
          properties: {
            channel: { type: 'string' }, chatId: { type: 'string' }, accountIndex: { type: 'number' },
            label: { type: 'string' }, maxChars: { type: 'number' },
          },
          required: ['channel'],
          additionalProperties: false,
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'mbot_get_status',
    description: 'Read MBot daemon health, compact conversation status/messages, or managed harness run status and truncated body (supports short prefixes and includeRaw opt-in).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' }, runId: { type: 'string' }, messageLimit: { type: 'number' },
        maxChars: { type: 'number' }, includeRaw: { type: 'boolean' },
        origin: { type: 'string', enum: ['all', 'human', 'mcp', 'api', 'routine', 'system'] },
        status: { type: 'string', enum: ['all', 'running', 'completed', 'failed', 'aborted'] }, limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mbot_read_blackboard',
    description: 'Read a conversation active Group Blackboard digests, affairs, workflow, and recent E-seq entries (supports conversationId short prefix or cwd lookup, and field/preset filtering).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' }, cwd: { type: 'string' },
        fields: { type: 'array', items: { type: 'string' } },
        excludeFields: { type: 'array', items: { type: 'string' } },
        preset: { type: 'string', enum: ['compact', 'affairs_only', 'worker_brief', 'verifier_audit', 'distiller', 'full'] },
        beforeSeq: { type: 'number' }, limit: { type: 'number' }, includeArchived: { type: 'boolean' },
        callerConversationId: { type: 'string' }, callerPartnerId: { type: 'string' }, callerCwd: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mbot_manage_harness',
    description: 'Wait for, steer, or abort Broker-managed child harness runs (supports unique runId short prefixes and compact projection).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['wait', 'steer', 'abort'] },
        runId: { type: 'string' }, runIds: { type: 'array', items: { type: 'string' } },
        text: { type: 'string' }, timeoutMs: { type: 'number' }, maxChars: { type: 'number' }, includeRaw: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'mbot_respond_permission',
    description: 'Approve or cancel a pending MBot permission ticket by requestId.',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' }, optionId: { type: 'string' }, cancelled: { type: 'boolean' } },
      required: ['requestId'],
      additionalProperties: false,
    },
  },
] as const;

const DispatchConversationArgsSchema = z.object({
  conversationId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  cwd: z.string().trim().min(1).optional(),
  kind: ConversationKindSchema.optional(),
  partnerId: z.string().trim().min(1).optional(),
  partnerIds: z.array(z.string().trim().min(1)).optional(),
  content: z.string().trim().min(1).max(100_000),
  mentions: z.array(z.string().trim().min(1)).optional(),
  harness: HarnessIdSchema.optional(),
  modelOverride: z.string().trim().min(1).optional(),
  effortLevel: EffortLevelSchema.optional(),
  permissionMode: NormalizedPermissionModeSchema,
  distillMode: DistillModeSchema.optional(),
  deliveryMode: MessageDeliveryModeSchema.optional(),
  callback: TaskCallbackRequestSchema.optional(),
});

const SpawnHarnessArgsSchema = z.object({
  prompt: z.string().trim().min(1),
  parentConversationId: z.string().trim().min(1).optional(),
  harness: HarnessIdSchema.optional(),
  agentName: z.string().trim().min(1).optional(),
  systemPrompt: z.string().optional(),
  role: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  cwd: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  permissionMode: NormalizedPermissionModeSchema,
  affairKey: z.string().trim().min(1).optional(),
  waveId: z.string().trim().min(1).optional(),
  wakePolicy: ManagedHarnessWakePolicySchema.optional(),
  wait: z.boolean().optional(),
  timeoutMs: z.number().finite().positive().optional(),
  notifyOnComplete: z.boolean().optional(),
  callback: TaskCallbackRequestSchema.optional(),
});

const GetStatusArgsSchema = z.object({
  conversationId: z.string().trim().min(1).optional(),
  runId: z.string().trim().min(1).optional(),
  messageLimit: z.number().int().min(1).max(100).optional(),
  maxChars: z.number().int().min(1).max(100_000).optional(),
  includeRaw: z.boolean().optional(),
  origin: z.union([z.literal('all'), ConversationOriginSchema]).optional(),
  status: z.union([z.literal('all'), ManagedHarnessRunStatusSchema]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const ReadBlackboardArgsSchema = z
  .object({
    conversationId: z.string().trim().min(1).optional(),
    cwd: z.string().trim().min(1).optional(),
    fields: z.array(z.string().trim().min(1)).optional(),
    excludeFields: z.array(z.string().trim().min(1)).optional(),
    preset: z.enum(['compact', 'affairs_only', 'worker_brief', 'verifier_audit', 'distiller', 'full']).optional(),
    beforeSeq: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    includeArchived: z.boolean().optional(),
    callerConversationId: z.string().trim().min(1).optional(),
    callerPartnerId: z.string().trim().min(1).optional(),
    callerCwd: z.string().trim().min(1).optional(),
  })
  .refine((d) => Boolean(d.conversationId || d.cwd), {
    message: 'mbot_read_blackboard requires either conversationId or cwd.',
  });

const ManageHarnessArgsSchema = z.object({
  action: z.enum(['wait', 'steer', 'abort']),
  runId: z.string().trim().min(1).optional(),
  runIds: z.array(z.string().trim().min(1)).optional(),
  text: z.string().trim().min(1).optional(),
  timeoutMs: z.number().finite().positive().optional(),
  maxChars: z.number().int().min(1).max(100_000).optional(),
  includeRaw: z.boolean().optional(),
});

const RespondPermissionArgsSchema = z.object({
  requestId: z.string().trim().min(1),
  optionId: z.string().trim().min(1).optional(),
  cancelled: z.boolean().optional(),
});

function runListPartners(facade: DaemonServiceFacade): unknown {
  return {
    partners: facade.listPartners().map((p) => ({
      partnerId: p.partnerId,
      name: p.name,
      description: p.description,
      defaultHarness: p.defaultHarness,
      modelTier: p.modelTier,
      defaultModel: p.defaultModel ?? null,
      mainAgent: p.mainAgent ?? false,
      subagent: p.subagent ?? false,
      skills: p.skills,
    })),
  };
}

function buildConversationMembers(
  partnerId: string | undefined,
  partnerIds: readonly string[] | undefined,
): Array<{ partnerId: string; role: 'lead' | 'specialist' }> {
  const ids = partnerIds && partnerIds.length > 0 ? partnerIds : [partnerId ?? 'default'];
  return ids.map((id, idx) => ({ partnerId: id, role: idx === 0 ? 'lead' : 'specialist' }));
}

function resolveOptionalConversation(facade: DaemonServiceFacade, conversationId?: string) {
  if (!conversationId) return undefined;
  const resolvedId = resolveConversationIdPrefix(facade, conversationId);
  return facade.getConversation(resolvedId);
}

function pickDefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

async function ensureDispatchConversation(
  facade: DaemonServiceFacade,
  args: z.infer<typeof DispatchConversationArgsSchema>,
  caller: CallerIdentity,
  members: Array<{ partnerId: string; role: 'lead' | 'specialist' }>,
  runtimeOverrides: Record<string, unknown>,
) {
  const existing = resolveOptionalConversation(facade, args.conversationId);
  if (existing) return { conversation: existing, existing: true };
  const conversation = await facade.createConversation({
    kind: args.kind ?? (members.length > 1 ? 'group' : 'dm'),
    title: args.title ?? `MCP: ${caller.callerId}`,
    cwd: args.cwd ?? process.cwd(),
    members,
    origin: caller.kind,
    initiatorId: caller.callerId,
    ...pickDefined({ distillMode: args.distillMode }),
    ...runtimeOverrides,
  });
  return { conversation, existing: false };
}

async function runDispatchConversation(
  facade: DaemonServiceFacade,
  rawArgs: unknown,
  caller: CallerIdentity,
): Promise<unknown> {
  const args = DispatchConversationArgsSchema.parse(rawArgs);
  const members = buildConversationMembers(args.partnerId, args.partnerIds);
  const runtimeOverrides = pickDefined({
    harness: args.harness,
    modelOverride: args.modelOverride,
    effortLevel: args.effortLevel,
    permissionMode: args.permissionMode,
  });
  const { conversation, existing } = await ensureDispatchConversation(facade, args, caller, members, runtimeOverrides);
  const defaultMentions = !existing && conversation.kind === 'group' ? members.map((m) => m.partnerId) : undefined;
  const mentions = args.mentions ?? defaultMentions;
  const posted = await facade.postMessage({
    conversationId: conversation.id,
    content: args.content,
    ...(mentions && mentions.length > 0 ? { mentions } : {}),
    ...pickDefined({ deliveryMode: args.deliveryMode, callback: args.callback }),
    ...(existing ? runtimeOverrides : {}),
    callerKind: caller.kind,
    callerId: caller.callerId,
  });
  return {
    conversationId: conversation.id,
    created: !existing,
    caller,
    userMessageId: posted.userMessage.id,
    dispatches: posted.dispatches,
    ...(posted.callbackRegistration ?? {}),
  };
}

async function runSpawnHarness(facade: DaemonServiceFacade, rawArgs: unknown): Promise<unknown> {
  const args = SpawnHarnessArgsSchema.parse(rawArgs);
  const run = await facade.spawnManagedHarness({
    ...args,
    parentConversationId: args.parentConversationId ?? 'standalone',
  });
  const reg = args.callback ? facade.getCallbackRegistrationByRunId?.(run.runId) : undefined;
  return { run, ...(reg ?? {}) };
}

function runGetStatus(facade: DaemonServiceFacade, rawArgs: unknown): unknown {
  const args = GetStatusArgsSchema.parse(rawArgs);
  const health = facade.getHealth();
  if (args.runId) {
    const resolvedRunId = resolveRunIdPrefix(facade, args.runId);
    const run = facade.getManagedHarness(resolvedRunId);
    return {
      health,
      run: run ? projectManagedRun(run, { maxChars: args.maxChars, includeRaw: args.includeRaw }) : null,
    };
  }
  if (args.conversationId) {
    const resolvedConvId = resolveConversationIdPrefix(facade, args.conversationId);
    return projectConversationStatus(facade, health, resolvedConvId, args);
  }
  return projectCompactStatusOverview(facade, health, args);
}

function resolveConversationByCwd(facade: DaemonServiceFacade, cwd: string): string {
  const norm = path.resolve(cwd.trim());
  const match = facade.listConversations().find((c) => c.cwd && path.resolve(c.cwd) === norm);
  if (!match) throw new Error(`Conversation not found for cwd: ${cwd}`);
  return match.id;
}

function attachWorkflowState(facade: DaemonServiceFacade, convId: string,
  snapshot: ReturnType<DaemonServiceFacade['getConversationBlackboard']>, payload: Record<string, unknown>) {
  const wb = facade.workflowBlackboard;
  const affairs = snapshot.affairs ?? (typeof wb?.getConversationAffairs === 'function' ? wb.getConversationAffairs(convId) : undefined);
  const workflow = snapshot.workflow ?? (typeof wb?.getConversationWorkflow === 'function' ? wb.getConversationWorkflow(convId) : undefined);
  if (affairs !== undefined) payload.affairs = affairs;
  if (workflow !== undefined) payload.workflow = workflow;
}

function buildBlackboardFallbackPayload(
  facade: DaemonServiceFacade,
  convId: string,
  args: z.infer<typeof ReadBlackboardArgsSchema>,
): Record<string, unknown> {
  const snapshot = facade.getConversationBlackboard(convId);
  const page = facade.pageBlackboardEntries({
    conversationId: convId,
    beforeSeq: args.beforeSeq,
    limit: args.limit ?? 20,
    includeArchived: args.includeArchived ?? false,
  });
  const payload: Record<string, unknown> = {
    conversationId: snapshot.conversationId,
    leaseEpoch: snapshot.leaseEpoch,
    unarchivedCount: snapshot.unarchivedCount,
    digests: snapshot.digests,
    entries: page.entries,
    nextCursor: page.nextCursor,
    total: page.total,
  };
  attachWorkflowState(facade, convId, snapshot, payload);
  return payload;
}

function resolveCallerAuth(facade: DaemonServiceFacade, partnerId: string): boolean {
  const partner = facade.listPartners().find((p) => p.partnerId === partnerId);
  return isMbotControlAuthorized({ partnerId, mbotControlEnabled: partner?.mbotControlEnabled });
}

function canUseFilteredRead(
  facade: DaemonServiceFacade,
  args: z.infer<typeof ReadBlackboardArgsSchema>,
  wantsProjection: boolean,
): boolean {
  if (typeof facade.workflowBlackboard?.readBlackboardFiltered !== 'function') return false;
  if (args.beforeSeq !== undefined || args.includeArchived !== undefined) return false;
  return wantsProjection || Boolean(args.cwd) || Boolean(args.callerConversationId);
}

function runReadBlackboard(facade: DaemonServiceFacade, rawArgs: unknown, caller: CallerIdentity): unknown {
  const args = ReadBlackboardArgsSchema.parse(rawArgs);
  const resolvedConvId = args.conversationId ? resolveConversationIdPrefix(facade, args.conversationId) : undefined;
  const wantsProjection = [args.fields?.length, args.excludeFields?.length, args.preset].some(Boolean);
  if (canUseFilteredRead(facade, args, wantsProjection)) {
    const callerPartnerId = args.callerPartnerId ?? caller.callerId;
    const isMbotControlAuthorized = args.callerConversationId ? resolveCallerAuth(facade, callerPartnerId) : undefined;
    return facade.workflowBlackboard!.readBlackboardFiltered({
      conversationId: resolvedConvId, cwd: args.cwd, fields: args.fields,
      excludeFields: args.excludeFields, preset: args.preset, entryLimit: args.limit,
      callerConversationId: args.callerConversationId, callerPartnerId,
      callerCwd: args.callerCwd, isMbotControlAuthorized,
    });
  }
  const convId = resolvedConvId ?? resolveConversationByCwd(facade, args.cwd!);
  const payload = buildBlackboardFallbackPayload(facade, convId, args);
  return wantsProjection
    ? projectBlackboardPayload(payload, { fields: args.fields, excludeFields: args.excludeFields, preset: args.preset })
    : payload;
}

async function runManageHarnessWait(
  facade: DaemonServiceFacade,
  args: z.infer<typeof ManageHarnessArgsSchema>,
): Promise<unknown> {
  const rawTargets = [...(args.runIds ?? []), ...(args.runId ? [args.runId] : [])];
  if (rawTargets.length === 0) {
    throw new Error('mbot_manage_harness action="wait" requires runId or non-empty runIds.');
  }
  const resolvedIds = [...new Set(rawTargets.map((id) => resolveRunIdPrefix(facade, id)))];
  const runs = await facade.waitManagedHarnesses(resolvedIds, args.timeoutMs);
  return {
    runs: runs.map((r) => projectManagedRun(r, { maxChars: args.maxChars, includeRaw: args.includeRaw })),
  };
}

async function runManageHarness(facade: DaemonServiceFacade, rawArgs: unknown): Promise<unknown> {
  const args = ManageHarnessArgsSchema.parse(rawArgs);
  if (args.action === 'wait') return runManageHarnessWait(facade, args);
  if (!args.runId) throw new Error(`mbot_manage_harness action="${args.action}" requires runId.`);
  const resolvedId = resolveRunIdPrefix(facade, args.runId);
  if (args.action === 'steer') {
    if (!args.text) throw new Error('mbot_manage_harness action="steer" requires non-empty text.');
    const result = await facade.steerManagedHarness(resolvedId, args.text);
    return { runId: resolvedId, result };
  }
  const run = await facade.abortManagedHarness(resolvedId);
  return { run: projectManagedRun(run, { maxChars: args.maxChars, includeRaw: args.includeRaw }) };
}

async function runRespondPermission(facade: DaemonServiceFacade, rawArgs: unknown): Promise<unknown> {
  const args = RespondPermissionArgsSchema.parse(rawArgs);
  const ticket = await facade.respondPermission(args.requestId, {
    ...(args.optionId !== undefined ? { optionId: args.optionId } : {}),
    ...(args.cancelled !== undefined ? { cancelled: args.cancelled } : {}),
  });
  return { ticket };
}

type McpToolExecutor = (
  facade: DaemonServiceFacade,
  rawArgs: unknown,
  caller: CallerIdentity,
) => Promise<unknown> | unknown;

const MCP_TOOL_EXECUTORS: Record<string, McpToolExecutor> = {
  mbot_list_partners: (facade) => runListPartners(facade),
  mbot_dispatch_conversation: (facade, rawArgs, caller) => runDispatchConversation(facade, rawArgs, caller),
  mbot_spawn_harness: (facade, rawArgs) => runSpawnHarness(facade, rawArgs),
  mbot_get_status: (facade, rawArgs) => runGetStatus(facade, rawArgs),
  mbot_read_blackboard: (facade, rawArgs, caller) => runReadBlackboard(facade, rawArgs, caller),
  mbot_manage_harness: (facade, rawArgs) => runManageHarness(facade, rawArgs),
  mbot_respond_permission: (facade, rawArgs) => runRespondPermission(facade, rawArgs),
};

export async function executeMbotMcpTool(
  facade: DaemonServiceFacade,
  toolName: string,
  rawArgs: unknown,
  caller: CallerIdentity,
): Promise<{ knownTool: boolean; data?: unknown; errorMessage?: string }> {
  const executor = Object.hasOwn(MCP_TOOL_EXECUTORS, toolName) ? MCP_TOOL_EXECUTORS[toolName] : undefined;
  if (!executor) return { knownTool: false, errorMessage: `Unknown tool "${toolName}".` };
  try {
    const normalizedArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? normalizeMcpToolArguments(rawArgs) : rawArgs;
    return { knownTool: true, data: await executor(facade, normalizedArgs, caller) };
  } catch (err) {
    return { knownTool: true, errorMessage: err instanceof Error ? err.message : String(err) };
  }
}
