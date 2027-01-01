/**
 * Purpose: Built-in partner-authorized mbot-control tools.* APIs for codemode (partners, non-secret settings, routes, dispatch, status).
 * Context: Enforces per-partner authorization (default partners enabled, others opt-in, managed child harnesses always blocked).
 * Exports/Usage: Export MBOT_CONTROL_FORBIDDEN_CODE, isMbotControlAuthorized, createCodemodeControlTools, MbotControlBridge, CodemodeControlTools.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

import { assertPlainObjectInput } from './input-guards.ts';

export const MBOT_CONTROL_FORBIDDEN_CODE = '[MBOT_CONTROL_FORBIDDEN]';
const DEFAULT_CONTROL_PARTNER_IDS = new Set(['default', 'default-agy', 'default-claude']);

export interface MbotControlAuthInput {
  readonly partnerId: string;
  readonly mbotControlEnabled?: boolean;
  readonly isManagedChild?: boolean;
}

export function isMbotControlAuthorized(input: MbotControlAuthInput): boolean {
  if (input.isManagedChild === true) return false;
  if (typeof input.mbotControlEnabled === 'boolean') return input.mbotControlEnabled;
  const id = input.partnerId.trim().toLowerCase();
  return DEFAULT_CONTROL_PARTNER_IDS.has(id);
}

export interface MbotControlBridge {
  listPartners(): Promise<unknown>;
  getPartner(input: { readonly partnerId: string }): Promise<unknown>;
  upsertPartner(input: {
    readonly mode: 'create' | 'edit';
    readonly partner: Record<string, unknown>;
    readonly partnerId?: string;
  }): Promise<unknown>;
  deletePartner(input: { readonly partnerId: string }): Promise<unknown>;
  getSettings(): Promise<unknown>;
  updateSettings(input: { readonly patch: Record<string, unknown> }): Promise<unknown>;
  listSmartRoutes(): Promise<unknown>;
  dispatchConversation(input: {
    readonly message: string;
    readonly partnerId?: string;
    readonly conversationId?: string;
    readonly title?: string;
    readonly cwd?: string;
  }): Promise<unknown>;
  getStatus(input?: { readonly conversationId?: string; readonly runId?: string }): Promise<unknown>;
  getWorkflow?: (conversationId: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
  upsertWorkflow?: (
    conversationId: string,
    workflow: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  deleteWorkflow?: (conversationId: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface CodemodeControlTools {
  mbot_list_partners(): Promise<unknown>;
  mbot_get_partner(input: { readonly partnerId?: string; readonly id?: string }): Promise<unknown>;
  mbot_upsert_partner(input: {
    readonly mode: 'create' | 'edit';
    readonly partner: Record<string, unknown>;
    readonly partnerId?: string;
  }): Promise<unknown>;
  mbot_delete_partner(input: { readonly partnerId?: string; readonly id?: string }): Promise<unknown>;
  mbot_get_settings(): Promise<unknown>;
  mbot_update_settings(input: { readonly patch: Record<string, unknown> }): Promise<unknown>;
  mbot_list_smart_routes(): Promise<unknown>;
  mbot_dispatch_conversation(input: {
    readonly message: string;
    readonly partnerId?: string;
    readonly conversationId?: string;
    readonly title?: string;
    readonly cwd?: string;
  }): Promise<unknown>;
  mbot_get_status(input?: { readonly conversationId?: string; readonly runId?: string }): Promise<unknown>;
  mbot_get_workflow(input: { readonly conversationId: string }): Promise<Record<string, unknown>>;
  mbot_upsert_workflow(input: {
    readonly conversationId: string;
    readonly workflow: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
  mbot_delete_workflow(input: { readonly conversationId: string }): Promise<Record<string, unknown>>;
}

export interface CreateCodemodeControlToolsOptions {
  readonly partnerId: string;
  readonly mbotControlEnabled?: boolean;
  readonly isManagedChild?: boolean;
  readonly bridge?: MbotControlBridge;
}

function requireAuthorizedBridge(options: CreateCodemodeControlToolsOptions): MbotControlBridge {
  if (
    !isMbotControlAuthorized({
      partnerId: options.partnerId,
      mbotControlEnabled: options.mbotControlEnabled,
      isManagedChild: options.isManagedChild,
    })
  ) {
    throw new Error(`${MBOT_CONTROL_FORBIDDEN_CODE} Partner "${options.partnerId}" is not authorized for mbot-control`);
  }
  if (!options.bridge) {
    throw new Error('[MBOT_CONTROL_UNAVAILABLE] mbot-control bridge is not configured');
  }
  return options.bridge;
}

function requireNonEmptyConversationId(conversationId: unknown): string {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('[MBOT_CONTROL_INVALID_INPUT] conversationId must be a non-empty string');
  }
  return conversationId.trim();
}

function requireWorkflowMethod<K extends 'getWorkflow' | 'upsertWorkflow' | 'deleteWorkflow'>(
  options: CreateCodemodeControlToolsOptions,
  method: K,
  toolName: string,
): NonNullable<MbotControlBridge[K]> {
  const bridge = requireAuthorizedBridge(options);
  const fn = bridge[method];
  if (!fn) {
    throw new Error(`[MBOT_CONTROL_UNAVAILABLE] ${toolName} is not configured on this bridge`);
  }
  return fn.bind(bridge) as NonNullable<MbotControlBridge[K]>;
}

function requireNonEmptyPartnerId(toolName: string, input: unknown): string {
  const rec = assertPlainObjectInput(toolName, input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
  const raw = typeof rec.partnerId === 'string' ? rec.partnerId : typeof rec.id === 'string' ? rec.id : '';
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('[MBOT_CONTROL_INVALID_INPUT] partnerId must be a non-empty string');
  }
  return trimmed;
}

function validateUpsertPartnerInput(input: unknown): {
  readonly mode: 'create' | 'edit';
  readonly partner: Record<string, unknown>;
  readonly partnerId?: string;
} {
  const rec = assertPlainObjectInput('mbot_upsert_partner', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
  if (rec.mode !== 'create' && rec.mode !== 'edit') {
    throw new Error(`[MBOT_CONTROL_INVALID_INPUT] mode must be "create" or "edit", got "${String(rec.mode)}"`);
  }
  if (!rec.partner || typeof rec.partner !== 'object' || Array.isArray(rec.partner)) {
    throw new Error('[MBOT_CONTROL_INVALID_INPUT] partner must be a JSON object');
  }
  const partnerId = typeof rec.partnerId === 'string' && rec.partnerId.trim() ? rec.partnerId.trim() : undefined;
  return {
    mode: rec.mode,
    partner: rec.partner as Record<string, unknown>,
    ...(partnerId !== undefined ? { partnerId } : {}),
  };
}

function validateUpdateSettingsInput(input: unknown): { readonly patch: Record<string, unknown> } {
  const rec = assertPlainObjectInput('mbot_update_settings', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
  if (!rec.patch || typeof rec.patch !== 'object' || Array.isArray(rec.patch)) {
    throw new Error('[MBOT_CONTROL_INVALID_INPUT] patch must be a JSON object');
  }
  return { patch: rec.patch as Record<string, unknown> };
}

function validateDispatchConvInput(input: unknown): {
  readonly message: string;
  readonly partnerId?: string;
  readonly conversationId?: string;
  readonly title?: string;
  readonly cwd?: string;
} {
  const rec = assertPlainObjectInput('mbot_dispatch_conversation', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
  if (typeof rec.message !== 'string' || !rec.message.trim()) {
    throw new Error('[MBOT_CONTROL_INVALID_INPUT] message must be a non-empty string');
  }
  return {
    message: rec.message.trim(),
    ...(typeof rec.partnerId === 'string' && rec.partnerId.trim() ? { partnerId: rec.partnerId.trim() } : {}),
    ...(typeof rec.conversationId === 'string' && rec.conversationId.trim() ? { conversationId: rec.conversationId.trim() } : {}),
    ...(typeof rec.title === 'string' && rec.title.trim() ? { title: rec.title.trim() } : {}),
    ...(typeof rec.cwd === 'string' && rec.cwd.trim() ? { cwd: rec.cwd.trim() } : {}),
  };
}

function buildWorkflowControlTools(
  options: CreateCodemodeControlToolsOptions,
): Pick<CodemodeControlTools, 'mbot_get_workflow' | 'mbot_upsert_workflow' | 'mbot_delete_workflow'> {
  return {
    async mbot_get_workflow(input) {
      const fn = requireWorkflowMethod(options, 'getWorkflow', 'mbot_get_workflow');
      const rec = assertPlainObjectInput('mbot_get_workflow', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
      return await fn(requireNonEmptyConversationId(rec.conversationId));
    },
    async mbot_upsert_workflow(input) {
      const fn = requireWorkflowMethod(options, 'upsertWorkflow', 'mbot_upsert_workflow');
      const rec = assertPlainObjectInput('mbot_upsert_workflow', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
      const conversationId = requireNonEmptyConversationId(rec.conversationId);
      if (!rec.workflow || typeof rec.workflow !== 'object' || Array.isArray(rec.workflow)) {
        throw new Error('[MBOT_CONTROL_INVALID_INPUT] workflow must be a JSON object');
      }
      return await fn(conversationId, rec.workflow as Record<string, unknown>);
    },
    async mbot_delete_workflow(input) {
      const fn = requireWorkflowMethod(options, 'deleteWorkflow', 'mbot_delete_workflow');
      const rec = assertPlainObjectInput('mbot_delete_workflow', input, { codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
      return await fn(requireNonEmptyConversationId(rec.conversationId));
    },
  };
}

export function createCodemodeControlTools(options: CreateCodemodeControlToolsOptions): CodemodeControlTools {
  return {
    async mbot_list_partners() { return requireAuthorizedBridge(options).listPartners(); },
    async mbot_get_partner(input) {
      const bridge = requireAuthorizedBridge(options);
      return bridge.getPartner({ partnerId: requireNonEmptyPartnerId('mbot_get_partner', input) });
    },
    async mbot_upsert_partner(input) {
      const bridge = requireAuthorizedBridge(options);
      return bridge.upsertPartner(validateUpsertPartnerInput(input));
    },
    async mbot_delete_partner(input) {
      const bridge = requireAuthorizedBridge(options);
      return bridge.deletePartner({ partnerId: requireNonEmptyPartnerId('mbot_delete_partner', input) });
    },
    async mbot_get_settings() { return requireAuthorizedBridge(options).getSettings(); },
    async mbot_update_settings(input) {
      const bridge = requireAuthorizedBridge(options);
      return bridge.updateSettings(validateUpdateSettingsInput(input));
    },
    async mbot_list_smart_routes() { return requireAuthorizedBridge(options).listSmartRoutes(); },
    async mbot_dispatch_conversation(input) {
      const bridge = requireAuthorizedBridge(options);
      return bridge.dispatchConversation(validateDispatchConvInput(input));
    },
    async mbot_get_status(input) {
      const bridge = requireAuthorizedBridge(options);
      assertPlainObjectInput('mbot_get_status', input, { allowUndefined: true, codePrefix: '[MBOT_CONTROL_INVALID_INPUT]' });
      return bridge.getStatus(input);
    },
    ...buildWorkflowControlTools(options),
  };
}
