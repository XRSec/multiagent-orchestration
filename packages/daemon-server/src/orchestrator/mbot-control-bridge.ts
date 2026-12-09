/**
 * Purpose: Secure, depth-guarded mbot-control bridge factory for per-partner mbot-runtime CodemodeControlTools.
 * Context: Exposes partner CRUD, non-secret WorkbenchSettings, smart routes, depth-limited dispatch, and compact status without permission approval or secrets.
 * Exports/Usage: Export MAX_MBOT_CONTROL_DISPATCH_DEPTH, createMbotControlBridgeFactory, createDaemonControlBridgeFactory, and bridge types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ../http/mbot-mcp-projection.ts.
 */
import { z } from 'zod';
import { isMbotControlAuthorized, type MbotControlBridge } from '@multiagent/agent-bridge';
import {
  UpdateWorkbenchSettingsInputSchema,
  UpsertPartnerWithGrantsInputSchema,
  type ConversationRecord,
  type DaemonServiceFacade,
  type DaemonWorkflowBlackboardFacade,
  type DeletePartnerResult,
  type PartnerDetailWithGrantsRecord,
  type RegisteredPartnerRecord,
  type SmartRouteRecord,
  type UpdateWorkbenchSettingsInput,
  type UpsertGroupWorkflowInput,
  type UpsertPartnerWithGrantsInput,
  type WorkbenchSettings,
} from '../contracts.ts';
import type { SmartRouteStore } from '../engines/smart-route-store.ts';
import {
  projectCompactStatusOverview,
  projectConversationStatus,
  projectManagedRun,
  resolveConversationIdPrefix,
  resolveRunIdPrefix,
} from '../http/mbot-mcp-projection.ts';
import type { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { canonicalizePartnerId } from './partner-registry.ts';

export const MAX_MBOT_CONTROL_DISPATCH_DEPTH = 2;

const SECRET_KEY_RE = /key|token|secret|password|header|credential/i;

const WorkflowStageBodySchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1),
  ownerPartnerId: z.string().trim().min(1).nullable().optional(),
  description: z.string().optional(),
  optional: z.boolean().optional(),
});

const UpsertWorkflowBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  activationHint: z.string().optional(),
  stages: z.array(WorkflowStageBodySchema).min(1).max(20),
});

export interface MbotControlBridgeContext {
  readonly partnerId: string;
  readonly conversationId: string;
  readonly workspaceRoot: string;
}

export type MbotControlBridgeFactory = (ctx: MbotControlBridgeContext) => MbotControlBridge;

export interface MbotControlDispatchInput {
  readonly message: string;
  readonly partnerId?: string;
  readonly conversationId?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly controlDispatchDepth: number;
  readonly origin: 'mcp';
  readonly initiatorId: string;
  readonly distillMode: 'off';
}

export interface MbotControlBridgeDeps {
  readonly listPartners: () => RegisteredPartnerRecord[];
  readonly getPartnerDetail: (partnerId: string) => Promise<PartnerDetailWithGrantsRecord>;
  readonly createPartner: (input: UpsertPartnerWithGrantsInput) => Promise<PartnerDetailWithGrantsRecord>;
  readonly updatePartner: (partnerId: string, input: UpsertPartnerWithGrantsInput) => Promise<PartnerDetailWithGrantsRecord>;
  readonly deletePartner: (partnerId: string) => Promise<DeletePartnerResult>;
  readonly settingsStore: Pick<WorkbenchSettingsStore, 'getSettings' | 'updateSettings'>;
  readonly listSmartRoutes: () => SmartRouteRecord[];
  readonly getConversation: (conversationId: string) => ConversationRecord | undefined;
  readonly dispatchConversation?: (input: MbotControlDispatchInput) => Promise<unknown>;
  readonly facade?: DaemonServiceFacade;
  readonly workflowBlackboard?: DaemonWorkflowBlackboardFacade;
  readonly resolveControlEnabled?: (partnerId: string) => boolean | undefined;
}

export interface DaemonControlBridgeFactoryOptions {
  readonly facade: DaemonServiceFacade;
  readonly settingsStore: Pick<WorkbenchSettingsStore, 'getSettings' | 'updateSettings'>;
  readonly smartRouteStore: Pick<SmartRouteStore, 'listRoutes'>;
  readonly resolveControlEnabled?: (partnerId: string) => boolean | undefined;
}

function assertNoSecretKeys(value: unknown, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretKeys(item, seen);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) {
      throw new Error(`[MBOT_CONTROL_SECRET_FIELD_FORBIDDEN] Secret field "${key}" is forbidden in mbot_update_settings.`);
    }
    assertNoSecretKeys(nested, seen);
  }
}

function parseNonEmptyId(value: string | undefined, label: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) {
    throw new Error(`[MBOT_CONTROL_VALIDATION_ERROR] ${label} must not be empty.`);
  }
  return trimmed;
}

function enrichPartnerControlState(
  partners: readonly RegisteredPartnerRecord[],
  resolveControlEnabled?: (partnerId: string) => boolean | undefined,
): RegisteredPartnerRecord[] {
  return partners.map((partner) => ({
    ...partner,
    mbotControlEnabled: isMbotControlAuthorized({
      partnerId: partner.partnerId,
      mbotControlEnabled: resolveControlEnabled?.(partner.partnerId) ?? partner.mbotControlEnabled,
    }),
  }));
}

async function executeUpsertPartner(
  deps: MbotControlBridgeDeps,
  input: {
    readonly mode: 'create' | 'edit';
    readonly partner: Record<string, unknown>;
    readonly partnerId?: string;
  },
): Promise<PartnerDetailWithGrantsRecord> {
  if (input.mode === 'create') {
    const raw = input.partnerId && !input.partner.id ? { ...input.partner, id: input.partnerId } : input.partner;
    const parsed = UpsertPartnerWithGrantsInputSchema.parse(raw);
    return deps.createPartner(parsed);
  }
  if (input.mode !== 'edit') {
    throw new Error(`[MBOT_CONTROL_VALIDATION_ERROR] Unsupported upsert mode "${String(input.mode)}".`);
  }
  const rawId = input.partnerId ?? (typeof input.partner.id === 'string' ? input.partner.id : undefined);
  const targetId = parseNonEmptyId(rawId, 'partnerId');
  const existing = await deps.getPartnerDetail(targetId);
  if (existing?.readOnly === true) {
    throw new Error(`[MBOT_CONTROL_READONLY_PARTNER] Partner "${targetId}" is read-only and cannot be edited.`);
  }
  const parsed = UpsertPartnerWithGrantsInputSchema.parse(input.partner);
  return deps.updatePartner(targetId, parsed);
}

async function executeDeletePartner(
  deps: MbotControlBridgeDeps,
  input: { readonly partnerId: string },
): Promise<DeletePartnerResult> {
  const targetId = parseNonEmptyId(input.partnerId, 'partnerId');
  if (canonicalizePartnerId(targetId) === 'default') {
    throw new Error(`[MBOT_CONTROL_PROTECTED_PARTNER] Built-in partner "${targetId}" cannot be deleted.`);
  }
  const existing = await deps.getPartnerDetail(targetId);
  if (existing?.builtIn === true || existing?.readOnly === true) {
    throw new Error(`[MBOT_CONTROL_PROTECTED_PARTNER] Protected partner "${targetId}" cannot be deleted.`);
  }
  return deps.deletePartner(targetId);
}

function executeUpdateSettings(
  deps: MbotControlBridgeDeps,
  input: { readonly patch: Record<string, unknown> },
): WorkbenchSettings {
  if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) {
    throw new Error('[MBOT_CONTROL_VALIDATION_ERROR] Settings patch must be a JSON object.');
  }
  assertNoSecretKeys(input.patch);
  const validated: UpdateWorkbenchSettingsInput = UpdateWorkbenchSettingsInputSchema.parse(input.patch);
  return deps.settingsStore.updateSettings(validated);
}

async function resolveOrCreateDispatchConversation(
  facade: DaemonServiceFacade,
  ctx: MbotControlBridgeContext,
  input: { readonly partnerId?: string; readonly conversationId?: string; readonly title?: string; readonly cwd?: string },
  initiatorId: string,
): Promise<{ readonly conversation: ConversationRecord; readonly created: boolean }> {
  if (input.conversationId) {
    const resolvedId = resolveConversationIdPrefix(facade, input.conversationId);
    if (resolvedId === ctx.conversationId) {
      throw new Error('[MBOT_CONTROL_SELF_DISPATCH_BLOCKED] Cannot dispatch back into caller conversation.');
    }
    const existing = facade.getConversation(resolvedId);
    if (!existing) throw new Error(`Conversation not found: ${resolvedId}`);
    return { conversation: existing, created: false };
  }
  const targetPartnerId = canonicalizePartnerId(input.partnerId?.trim() || 'default');
  const conversation = await facade.createConversation({
    kind: 'dm',
    title: input.title?.trim() || `Control: ${ctx.partnerId}`,
    cwd: input.cwd?.trim() || ctx.workspaceRoot,
    members: [{ partnerId: targetPartnerId, role: 'lead' }],
    origin: 'mcp',
    initiatorId,
    distillMode: 'off',
  });
  return { conversation, created: true };
}

function computeNextControlDispatchDepth(deps: MbotControlBridgeDeps, callerConversationId: string): number {
  const callerConv = deps.getConversation(callerConversationId);
  const rawDepth = callerConv?.meta?.controlDispatchDepth;
  const currentDepth = typeof rawDepth === 'number' && Number.isFinite(rawDepth) ? rawDepth : 0;
  if (currentDepth >= MAX_MBOT_CONTROL_DISPATCH_DEPTH) {
    throw new Error(`[MBOT_CONTROL_MAX_DEPTH] Exceeded max internal control dispatch depth (${MAX_MBOT_CONTROL_DISPATCH_DEPTH}).`);
  }
  return currentDepth + 1;
}

function buildCustomDispatchInput(
  input: { readonly partnerId?: string; readonly title?: string; readonly cwd?: string },
  message: string,
  conversationId: string | undefined,
  nextDepth: number,
  initiatorId: string,
): MbotControlDispatchInput {
  return {
    message,
    ...(input.partnerId ? { partnerId: input.partnerId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    controlDispatchDepth: nextDepth,
    origin: 'mcp',
    initiatorId,
    distillMode: 'off',
  };
}

async function executeDispatchConversation(
  deps: MbotControlBridgeDeps,
  ctx: MbotControlBridgeContext,
  input: {
    readonly message: string;
    readonly partnerId?: string;
    readonly conversationId?: string;
    readonly title?: string;
    readonly cwd?: string;
  },
): Promise<unknown> {
  const message = parseNonEmptyId(input.message, 'message');
  const rawConvId = input.conversationId?.trim() || undefined;
  if (rawConvId === ctx.conversationId) {
    throw new Error('[MBOT_CONTROL_SELF_DISPATCH_BLOCKED] Cannot dispatch back into caller conversation.');
  }
  const nextDepth = computeNextControlDispatchDepth(deps, ctx.conversationId);
  const initiatorId = `partner:${ctx.partnerId}`;
  if (deps.dispatchConversation) {
    return deps.dispatchConversation(buildCustomDispatchInput(input, message, rawConvId, nextDepth, initiatorId));
  }
  if (!deps.facade) throw new Error('[MBOT_CONTROL_UNAVAILABLE] Dispatch facade is not configured.');
  const { conversation, created } = await resolveOrCreateDispatchConversation(deps.facade, ctx, { ...input, conversationId: rawConvId }, initiatorId);
  await deps.facade.updateConversation(conversation.id, { meta: { controlDispatchDepth: nextDepth } });
  const posted = await deps.facade.postMessage({ conversationId: conversation.id, content: message, callerKind: 'mcp', callerId: initiatorId });
  return { conversationId: conversation.id, created, controlDispatchDepth: nextDepth, userMessageId: posted.userMessage.id, dispatches: posted.dispatches };
}

function executeGetStatus(
  deps: MbotControlBridgeDeps,
  input?: { readonly conversationId?: string; readonly runId?: string },
): unknown {
  const facade = deps.facade;
  if (!facade) throw new Error('[MBOT_CONTROL_UNAVAILABLE] Status facade is not configured.');
  const health = facade.getHealth();
  if (input?.runId) {
    const resolvedRunId = resolveRunIdPrefix(facade, input.runId);
    const run = facade.getManagedHarness(resolvedRunId);
    return { health, run: run ? projectManagedRun(run) : null };
  }
  if (input?.conversationId) {
    const resolvedConvId = resolveConversationIdPrefix(facade, input.conversationId);
    return projectConversationStatus(facade, health, resolvedConvId, {});
  }
  return projectCompactStatusOverview(facade, health, {});
}

function requireWorkflowFacade(deps: MbotControlBridgeDeps): DaemonWorkflowBlackboardFacade {
  const wb = deps.workflowBlackboard ?? deps.facade?.workflowBlackboard;
  if (!wb) {
    throw new Error('[MBOT_CONTROL_UNAVAILABLE] Workflow blackboard facade is not configured.');
  }
  return wb;
}

function resolveWorkflowConvId(deps: MbotControlBridgeDeps, conversationId: string): string {
  const needle = parseNonEmptyId(conversationId, 'conversationId');
  return deps.facade ? resolveConversationIdPrefix(deps.facade, needle) : needle;
}

function parseWorkflowInput(raw: Record<string, unknown>): UpsertGroupWorkflowInput {
  const parsed = UpsertWorkflowBodySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'workflow'}: ${i.message}`).join('; ');
  throw new Error(`[MBOT_CONTROL_VALIDATION_ERROR] Invalid workflow payload: ${detail}`);
}

function executeGetWorkflow(deps: MbotControlBridgeDeps, conversationId: string): Record<string, unknown> {
  const wb = requireWorkflowFacade(deps);
  const convId = resolveWorkflowConvId(deps, conversationId);
  return { conversationId: convId, ...wb.getConversationWorkflow(convId) };
}

function executeUpsertWorkflow(
  deps: MbotControlBridgeDeps,
  conversationId: string,
  workflow: Record<string, unknown>,
): Record<string, unknown> {
  const wb = requireWorkflowFacade(deps);
  const convId = resolveWorkflowConvId(deps, conversationId);
  const parsed = parseWorkflowInput(workflow);
  return { conversationId: convId, ...wb.upsertConversationWorkflow(convId, parsed) };
}

function executeDeleteWorkflow(deps: MbotControlBridgeDeps, conversationId: string): Record<string, unknown> {
  const wb = requireWorkflowFacade(deps);
  const convId = resolveWorkflowConvId(deps, conversationId);
  return { conversationId: convId, deleted: true, ...wb.deleteConversationWorkflow(convId) };
}

export function createMbotControlBridgeFactory(deps: MbotControlBridgeDeps): MbotControlBridgeFactory {
  return (ctx: MbotControlBridgeContext): MbotControlBridge => ({
    listPartners: async () => enrichPartnerControlState(deps.listPartners(), deps.resolveControlEnabled),
    getPartner: async (input) => deps.getPartnerDetail(parseNonEmptyId(input.partnerId, 'partnerId')),
    upsertPartner: async (input) => executeUpsertPartner(deps, input),
    deletePartner: async (input) => executeDeletePartner(deps, input),
    getSettings: async () => deps.settingsStore.getSettings(),
    updateSettings: async (input) => executeUpdateSettings(deps, input),
    listSmartRoutes: async () => deps.listSmartRoutes(),
    dispatchConversation: async (input) => executeDispatchConversation(deps, ctx, input),
    getStatus: async (input) => executeGetStatus(deps, input),
    getWorkflow: async (conversationId) => executeGetWorkflow(deps, conversationId),
    upsertWorkflow: async (conversationId, workflow) => executeUpsertWorkflow(deps, conversationId, workflow),
    deleteWorkflow: async (conversationId) => executeDeleteWorkflow(deps, conversationId),
  });
}

export function createDaemonControlBridgeFactory(options: DaemonControlBridgeFactoryOptions): MbotControlBridgeFactory {
  const { facade, smartRouteStore, resolveControlEnabled } = options;
  return createMbotControlBridgeFactory({
    facade,
    workflowBlackboard: facade.workflowBlackboard,
    listPartners: () => facade.listPartners(),
    getPartnerDetail: (partnerId) => facade.getPartnerDetail(partnerId),
    createPartner: (input) => facade.createPartner(input),
    updatePartner: (partnerId, input) => facade.updatePartner(partnerId, input),
    deletePartner: (partnerId) => facade.deletePartner(partnerId),
    settingsStore: {
      getSettings: () => options.settingsStore.getSettings(),
      updateSettings: (patch) => facade.updateSettings(patch),
    },
    listSmartRoutes: () => smartRouteStore.listRoutes(),
    getConversation: (conversationId) => facade.getConversation(conversationId),
    resolveControlEnabled,
  });
}
