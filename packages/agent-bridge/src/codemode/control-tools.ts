/**
 * Purpose: Built-in partner-authorized mbot-control tools.* APIs for codemode (partners, non-secret settings, routes, dispatch, status).
 * Context: Enforces per-partner authorization (default partners enabled, others opt-in, managed child harnesses always blocked).
 * Exports/Usage: Export MBOT_CONTROL_FORBIDDEN_CODE, isMbotControlAuthorized, createCodemodeControlTools, MbotControlBridge, CodemodeControlTools.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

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
  mbot_get_partner(input: { readonly partnerId: string }): Promise<unknown>;
  mbot_upsert_partner(input: {
    readonly mode: 'create' | 'edit';
    readonly partner: Record<string, unknown>;
    readonly partnerId?: string;
  }): Promise<unknown>;
  mbot_delete_partner(input: { readonly partnerId: string }): Promise<unknown>;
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

function buildWorkflowControlTools(
  options: CreateCodemodeControlToolsOptions,
): Pick<CodemodeControlTools, 'mbot_get_workflow' | 'mbot_upsert_workflow' | 'mbot_delete_workflow'> {
  return {
    async mbot_get_workflow(input) {
      const fn = requireWorkflowMethod(options, 'getWorkflow', 'mbot_get_workflow');
      return await fn(requireNonEmptyConversationId(input?.conversationId));
    },
    async mbot_upsert_workflow(input) {
      const fn = requireWorkflowMethod(options, 'upsertWorkflow', 'mbot_upsert_workflow');
      const conversationId = requireNonEmptyConversationId(input?.conversationId);
      if (!input?.workflow || typeof input.workflow !== 'object' || Array.isArray(input.workflow)) {
        throw new Error('[MBOT_CONTROL_INVALID_INPUT] workflow must be a JSON object');
      }
      return await fn(conversationId, input.workflow);
    },
    async mbot_delete_workflow(input) {
      const fn = requireWorkflowMethod(options, 'deleteWorkflow', 'mbot_delete_workflow');
      return await fn(requireNonEmptyConversationId(input?.conversationId));
    },
  };
}

export function createCodemodeControlTools(options: CreateCodemodeControlToolsOptions): CodemodeControlTools {
  return {
    async mbot_list_partners() { return requireAuthorizedBridge(options).listPartners(); },
    async mbot_get_partner(input) { return requireAuthorizedBridge(options).getPartner(input); },
    async mbot_upsert_partner(input) { return requireAuthorizedBridge(options).upsertPartner(input); },
    async mbot_delete_partner(input) { return requireAuthorizedBridge(options).deletePartner(input); },
    async mbot_get_settings() { return requireAuthorizedBridge(options).getSettings(); },
    async mbot_update_settings(input) { return requireAuthorizedBridge(options).updateSettings(input); },
    async mbot_list_smart_routes() { return requireAuthorizedBridge(options).listSmartRoutes(); },
    async mbot_dispatch_conversation(input) { return requireAuthorizedBridge(options).dispatchConversation(input); },
    async mbot_get_status(input) { return requireAuthorizedBridge(options).getStatus(input); },
    ...buildWorkflowControlTools(options),
  };
}
