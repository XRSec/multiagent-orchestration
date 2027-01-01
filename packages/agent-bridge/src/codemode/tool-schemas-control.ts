/**
 * Purpose: Complete self-describing parameter and return-shape schemas for all 12 `mbot_*` control tools and shared schema builders.
 * Context: Keeps tool-schemas.ts under the 500-line ceiling while giving models exact JSON schemas for partner, settings, route, status, dispatch, and workflow control APIs.
 * Exports/Usage: Export CodemodeToolSchemaEntry, schema builder primitives, shared enums, and MBOT_CONTROL_TOOL_SCHEMAS.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

export interface CodemodeToolSchemaEntry {
  readonly name: string;
  readonly signature: string;
  readonly description: string;
  readonly returns?: string;
  readonly inputSchema: Record<string, unknown>;
}

export function schemaObj(
  properties: Record<string, unknown>,
  required?: readonly string[],
  additionalProperties = false,
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
    additionalProperties,
  };
}

export function schemaArr(items: Record<string, unknown>): Record<string, unknown> {
  return { type: 'array', items };
}

export const STR = { type: 'string' } as const;
export const NUM = { type: 'number' } as const;
export const BOOL = { type: 'boolean' } as const;
export const NULLABLE_STR = { type: ['string', 'null'] } as const;
export const HARNESS_ENUM = { type: 'string', enum: ['agy', 'claude-code'] } as const;
export const EFFORT_ENUM = {
  type: 'string',
  enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
} as const;
export const PERMISSION_MODE_ENUM = {
  type: 'string',
  enum: ['default', 'accept-edits', 'auto', 'bypass'],
} as const;

const NULLABLE_EFFORT_ENUM = {
  type: ['string', 'null'],
  enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', null],
} as const;

const NULLABLE_PERMISSION_MODE_ENUM = {
  type: ['string', 'null'],
  enum: ['default', 'accept-edits', 'auto', 'bypass', null],
} as const;

const WORKFLOW_STAGE_SCHEMA = schemaObj(
  {
    id: STR,
    label: STR,
    ownerPartnerId: NULLABLE_STR,
    description: STR,
    optional: BOOL,
  },
  ['id', 'label'],
);

const PARTNER_UPSERT_PAYLOAD_SCHEMA = schemaObj(
  {
    id: STR,
    name: STR,
    description: STR,
    defaultHarness: HARNESS_ENUM,
    modelTier: { type: 'string', enum: ['flash_lite', 'flash', 'pro', 'inherit'] },
    harnessModels: {
      type: ['object', 'null'],
      properties: { agy: NULLABLE_STR, 'claude-code': NULLABLE_STR },
      additionalProperties: false,
    },
    passiveModels: { type: ['object', 'null'] },
    defaultModel: NULLABLE_STR,
    defaultEffort: NULLABLE_EFFORT_ENUM,
    ultracode: BOOL,
    fallbackModels: schemaArr(STR),
    defaultPermissionMode: NULLABLE_PERMISSION_MODE_ENUM,
    mainAgent: BOOL,
    subagent: BOOL,
    mbotControlEnabled: BOOL,
    guideOnly: BOOL,
    internalOnly: BOOL,
    nativeTools: schemaArr(STR),
    soulMarkdown: STR,
    mcpConfig: schemaObj({ servers: { type: 'object' } }),
    skills: schemaArr(STR),
    skillGrants: { type: 'object' },
    delegatesTo: schemaArr(STR),
    avatar: NULLABLE_STR,
    avatarColor: NULLABLE_STR,
    tags: schemaArr(STR),
  },
  ['name', 'description', 'modelTier', 'nativeTools', 'soulMarkdown'],
  true,
);

const SETTINGS_PATCH_SCHEMA = schemaObj(
  {
    defaultCwd: STR,
    permissionPolicy: { type: 'string', enum: ['ask', 'auto-readonly', 'bypass'] },
    defaultTaskPermissionMode: PERMISSION_MODE_ENUM,
    defaultPartnerPermissionMode: PERMISSION_MODE_ENUM,
    defaultHarness: HARNESS_ENUM,
    defaultStartupModel: NULLABLE_STR,
    defaultAuxModel: NULLABLE_STR,
    defaultCompanionModel: NULLABLE_STR,
    defaultMemoryCurationModel: NULLABLE_STR,
    defaultPassiveModels: { type: ['object', 'null'] },
    sidebarShortcuts: { type: 'object' },
    contextRollover: { type: 'object' },
    idleRelease: { type: 'object' },
    remoteAccess: { type: 'object' },
    callbacks: { type: 'object' },
    locale: { type: 'string', enum: ['zh-CN', 'en-US'] },
  },
  undefined,
  true,
);

export const MBOT_CONTROL_TOOL_SCHEMAS: Readonly<Record<string, CodemodeToolSchemaEntry>> = {
  mbot_list_partners: {
    name: 'mbot_list_partners',
    signature: 'mbot_list_partners()',
    description: 'List all registered workspace and bundled MBot partners with effective mbotControlEnabled status.',
    returns: 'Array<RegisteredPartnerRecord> (partnerId, name, description, defaultHarness, modelTier, mbotControlEnabled, ...)',
    inputSchema: schemaObj({}),
  },
  mbot_get_partner: {
    name: 'mbot_get_partner',
    signature: 'mbot_get_partner({ partnerId })',
    description: 'Fetch full manifest, SOUL.md, MCP config, skill grants, and mounted skills for a single partner (also accepts { id } alias).',
    returns: 'PartnerDetailWithGrantsRecord ({ partnerId, builtIn, readOnly, manifest, soulMarkdown, mcpConfig, mountedSkills })',
    inputSchema: schemaObj({ partnerId: STR, id: STR }),
  },
  mbot_upsert_partner: {
    name: 'mbot_upsert_partner',
    signature: 'mbot_upsert_partner({ mode: "create"|"edit", partnerId?, partner: { id?, name, description, modelTier, nativeTools, soulMarkdown, ... } })',
    description: 'Create a new partner or update an existing editable partner manifest, SOUL.md, MCP config, and skill grants.',
    returns: 'PartnerDetailWithGrantsRecord',
    inputSchema: schemaObj(
      {
        mode: { type: 'string', enum: ['create', 'edit'] },
        partnerId: STR,
        partner: PARTNER_UPSERT_PAYLOAD_SCHEMA,
      },
      ['mode', 'partner'],
    ),
  },
  mbot_delete_partner: {
    name: 'mbot_delete_partner',
    signature: 'mbot_delete_partner({ partnerId })',
    description: 'Delete a non-built-in, non-read-only partner by partnerId (also accepts { id } alias).',
    returns: '{ partnerId, deleted: true, ... }',
    inputSchema: schemaObj({ partnerId: STR, id: STR }),
  },
  mbot_get_settings: {
    name: 'mbot_get_settings',
    signature: 'mbot_get_settings()',
    description: 'Read current non-secret MBot WorkbenchSettings (default harness, models, permission modes, rollover, locale, etc.).',
    returns: 'WorkbenchSettings object',
    inputSchema: schemaObj({}),
  },
  mbot_update_settings: {
    name: 'mbot_update_settings',
    signature: 'mbot_update_settings({ patch: { defaultCwd?, defaultHarness?, defaultStartupModel?, permissionPolicy?, ... } })',
    description: 'Update non-secret MBot WorkbenchSettings fields; any secret-looking keys (key/token/secret/password/header/credential) are rejected.',
    returns: 'Updated WorkbenchSettings object',
    inputSchema: schemaObj({ patch: SETTINGS_PATCH_SCHEMA }, ['patch']),
  },
  mbot_list_smart_routes: {
    name: 'mbot_list_smart_routes',
    signature: 'mbot_list_smart_routes()',
    description: 'List configured MBot Smart Routes and their target model/harness rules.',
    returns: 'Array<SmartRouteRecord>',
    inputSchema: schemaObj({}),
  },
  mbot_dispatch_conversation: {
    name: 'mbot_dispatch_conversation',
    signature: 'mbot_dispatch_conversation({ message, partnerId?, conversationId?, title?, cwd? })',
    description: 'Create a DM conversation (or reuse an existing non-self conversationId/prefix) and post a depth-guarded message.',
    returns: '{ conversationId, created, controlDispatchDepth, userMessageId, dispatches }',
    inputSchema: schemaObj(
      { message: STR, partnerId: STR, conversationId: STR, title: STR, cwd: STR },
      ['message'],
    ),
  },
  mbot_get_status: {
    name: 'mbot_get_status',
    signature: 'mbot_get_status({ conversationId?, runId? }?)',
    description: 'Get compact MBot daemon health overview, or drill into a specific conversationId or managed harness runId (prefix match supported).',
    returns: '{ health, run? } | { health, conversation, ... } | { health, conversations, ... }',
    inputSchema: schemaObj({ conversationId: STR, runId: STR }),
  },
  mbot_get_workflow: {
    name: 'mbot_get_workflow',
    signature: 'mbot_get_workflow({ conversationId })',
    description: 'Read the configured workflow definition and active workflow run state for a conversation.',
    returns: '{ conversationId, workflow, activeRun? }',
    inputSchema: schemaObj({ conversationId: STR }, ['conversationId']),
  },
  mbot_upsert_workflow: {
    name: 'mbot_upsert_workflow',
    signature: 'mbot_upsert_workflow({ conversationId, workflow: { id?, name, description?, enabled?, activationHint?, stages: [{ id, label, ownerPartnerId?, description?, optional? }] } })',
    description: 'Create or replace the configured workflow template (1..20 stages) bound to a conversation.',
    returns: '{ conversationId, workflow }',
    inputSchema: schemaObj(
      {
        conversationId: STR,
        workflow: schemaObj(
          {
            id: STR,
            name: STR,
            description: STR,
            enabled: BOOL,
            activationHint: STR,
            stages: schemaArr(WORKFLOW_STAGE_SCHEMA),
          },
          ['name', 'stages'],
        ),
      },
      ['conversationId', 'workflow'],
    ),
  },
  mbot_delete_workflow: {
    name: 'mbot_delete_workflow',
    signature: 'mbot_delete_workflow({ conversationId })',
    description: 'Delete the configured workflow definition from a conversation.',
    returns: '{ conversationId, deleted: true, ... }',
    inputSchema: schemaObj({ conversationId: STR }, ['conversationId']),
  },
};
