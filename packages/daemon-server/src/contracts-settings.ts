/**
 * Purpose: Frozen Workbench Settings and Partner Detail/CRUD wire contracts for @multiagent/daemon-server.
 * Context: Re-exported by ./contracts.ts to stay within per-file size budgets while serving Web UI v2 settings & partner management.
 * Exports/Usage: Import schemas and types via '@multiagent/daemon-server/contracts' or './contracts-settings.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema,
  HarnessIdSchema,
  ModelTierSchema,
  PartnerIdSchema,
  PartnerMcpConfigSchema,
  PassiveModelsConfigSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type HarnessId,
  type ModelTier,
  type PassiveModelsConfig,
  type SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';

export { PassiveModelsConfigSchema, type PassiveModelsConfig };

import type { ImportSourceId } from './imports/types.ts';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  RemoteAccessSettingsSchema,
  UpdateRemoteAccessSettingsInputSchema,
  type RemoteAccessSettings,
  type UpdateRemoteAccessSettingsInput,
} from './contracts-remote-access.ts';
import {
  CallbackSettingsSchema,
  DEFAULT_CALLBACK_SETTINGS,
  UpdateCallbackSettingsInputSchema,
  type CallbackSettings,
  type UpdateCallbackSettingsInput,
} from './contracts-callbacks.ts';

export * from './contracts-remote-access.ts';
export * from './contracts-callbacks.ts';

// ---------------------------------------------------------------------------
// Session Import Wire Contracts
// ---------------------------------------------------------------------------

export const IMPORT_SOURCE_IDS = ['antigravity', 'claude'] as const;
export const ImportSourceIdSchema = z.enum(IMPORT_SOURCE_IDS);
export const IMPORT_SOURCE_INPUT_IDS = ['antigravity', 'claude', 'antigravity-cli', 'claude-code'] as const;
export const ImportSourceInputSchema = z.enum(IMPORT_SOURCE_INPUT_IDS);

export const ExecuteImportInputSchema = z.object({
  source: ImportSourceInputSchema,
  externalId: z.string().trim().min(1),
  forceReimport: z.boolean().optional(),
});

export type ExecuteImportInput = z.input<typeof ExecuteImportInputSchema>;

export interface SessionImportRecord {
  readonly importId: string;
  readonly source: ImportSourceId;
  readonly externalId: string;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly useDefaultAgent: boolean;
  readonly detectedAgent: string | null;
  readonly model: string | null;
  readonly appDataDir?: string;
  readonly hasGlobalAgentFile: boolean;
  readonly pendingImportHandoff: boolean;
  readonly importedMessageCount: number;
  readonly importedToolCallCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// ---------------------------------------------------------------------------
// Workbench Settings Contracts
// ---------------------------------------------------------------------------

export const UI_LOCALES = ['system', 'zh-CN', 'en-US'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];
export const UiLocaleSchema = z.enum(UI_LOCALES);

export const WORKBENCH_PERMISSION_POLICIES = ['auto-allow', 'ask'] as const;
export type WorkbenchPermissionPolicy = (typeof WORKBENCH_PERMISSION_POLICIES)[number];
export const WorkbenchPermissionPolicySchema = z.enum(WORKBENCH_PERMISSION_POLICIES);

export interface SidebarShortcutsConfig {
  readonly partners: boolean;
  readonly importSession: boolean;
  readonly routines: boolean;
}

export const SidebarShortcutsConfigSchema = z.object({
  partners: z.boolean(),
  importSession: z.boolean(),
  routines: z.boolean(),
});

export interface IdleReleaseSettings {
  readonly primaryMinutes: number;
  readonly automatedMinutes: number;
  readonly companionMinutes: number;
  readonly maxIdleResident: number;
}

export const DEFAULT_IDLE_RELEASE_SETTINGS: IdleReleaseSettings = {
  primaryMinutes: 15,
  automatedMinutes: 3,
  companionMinutes: 5,
  maxIdleResident: 8,
};

export const IdleReleaseSettingsSchema = z.object({
  primaryMinutes: z.number().int().min(0).max(1440),
  automatedMinutes: z.number().int().min(0).max(1440),
  companionMinutes: z.number().int().min(0).max(1440),
  maxIdleResident: z.number().int().min(0).max(64),
});

export type { SessionPermissionMode };

const ContextRolloverSchema = z.object({ claudeProfile: z.enum(['compact', 'balanced', 'extended']) });
export type ContextRollover = z.infer<typeof ContextRolloverSchema>;

export interface WorkbenchSettings {
  readonly defaultCwd: string;
  readonly permissionPolicy: WorkbenchPermissionPolicy;
  readonly defaultTaskPermissionMode: SessionPermissionMode;
  readonly defaultPartnerPermissionMode: SessionPermissionMode;
  readonly defaultHarness: HarnessId;
  readonly defaultStartupModel?: string | null;
  readonly defaultAuxModel?: string | null;
  readonly defaultCompanionModel?: string | null;
  readonly defaultMemoryCurationModel?: string | null;
  readonly defaultPassiveModels?: PassiveModelsConfig | null;
  readonly sidebarShortcuts: SidebarShortcutsConfig;
  readonly contextRollover?: ContextRollover;
  readonly idleRelease: IdleReleaseSettings;
  readonly remoteAccess?: RemoteAccessSettings;
  readonly callbacks?: CallbackSettings;
  readonly locale?: UiLocale;
  readonly updatedAt: string;
}

export const WorkbenchSettingsSchema = z.object({
  defaultCwd: z.string().trim().min(1),
  permissionPolicy: WorkbenchPermissionPolicySchema,
  defaultTaskPermissionMode: SessionPermissionModeSchema,
  defaultPartnerPermissionMode: SessionPermissionModeSchema,
  defaultHarness: HarnessIdSchema,
  defaultStartupModel: z.string().trim().min(1).nullable().optional(),
  defaultAuxModel: z.string().trim().min(1).nullable().optional(),
  defaultCompanionModel: z.string().trim().min(1).nullable().optional(),
  defaultMemoryCurationModel: z.string().trim().min(1).nullable().optional(),
  defaultPassiveModels: PassiveModelsConfigSchema.nullable().optional(),
  sidebarShortcuts: SidebarShortcutsConfigSchema,
  contextRollover: ContextRolloverSchema.optional(),
  idleRelease: IdleReleaseSettingsSchema,
  remoteAccess: RemoteAccessSettingsSchema.optional(),
  callbacks: CallbackSettingsSchema.optional(),
  locale: UiLocaleSchema.optional(),
  updatedAt: z.string().min(1),
});

export interface UpdateWorkbenchSettingsInput {
  readonly defaultCwd?: string;
  readonly permissionPolicy?: WorkbenchPermissionPolicy;
  readonly defaultTaskPermissionMode?: SessionPermissionMode;
  readonly defaultPartnerPermissionMode?: SessionPermissionMode;
  readonly defaultHarness?: HarnessId;
  readonly defaultStartupModel?: string | null;
  readonly defaultAuxModel?: string | null;
  readonly defaultCompanionModel?: string | null;
  readonly defaultMemoryCurationModel?: string | null;
  readonly defaultPassiveModels?: PassiveModelsConfig | null;
  readonly sidebarShortcuts?: Partial<SidebarShortcutsConfig>;
  readonly contextRollover?: ContextRollover;
  readonly idleRelease?: Partial<IdleReleaseSettings>;
  readonly remoteAccess?: UpdateRemoteAccessSettingsInput;
  readonly callbacks?: UpdateCallbackSettingsInput;
  readonly locale?: UiLocale;
}

export const UpdateWorkbenchSettingsInputSchema = z.object({
  defaultCwd: z.string().trim().min(1).optional(),
  permissionPolicy: WorkbenchPermissionPolicySchema.optional(),
  defaultTaskPermissionMode: SessionPermissionModeSchema.optional(),
  defaultPartnerPermissionMode: SessionPermissionModeSchema.optional(),
  defaultHarness: HarnessIdSchema.optional(),
  defaultStartupModel: z.string().trim().min(1).nullable().optional(),
  defaultAuxModel: z.string().trim().min(1).nullable().optional(),
  defaultCompanionModel: z.string().trim().min(1).nullable().optional(),
  defaultMemoryCurationModel: z.string().trim().min(1).nullable().optional(),
  defaultPassiveModels: PassiveModelsConfigSchema.nullable().optional(),
  sidebarShortcuts: SidebarShortcutsConfigSchema.partial().optional(),
  contextRollover: ContextRolloverSchema.optional(),
  idleRelease: IdleReleaseSettingsSchema.partial().optional(),
  remoteAccess: UpdateRemoteAccessSettingsInputSchema.optional(),
  callbacks: UpdateCallbackSettingsInputSchema.optional(),
  locale: UiLocaleSchema.optional(),
});

export { DEFAULT_CALLBACK_SETTINGS, DEFAULT_REMOTE_ACCESS_SETTINGS };

// ---------------------------------------------------------------------------
// Partner Detail & CRUD Contracts
// ---------------------------------------------------------------------------

export interface PartnerSkillSummary {
  readonly name: string;
  readonly relativePath: string;
  readonly description?: string;
}

export type PartnerMcpServerDefinition =
  | {
      readonly type: 'http';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly warmup?: boolean;
    }
  | {
      readonly type: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
    };

export interface PartnerDetailRecord {
  readonly id: string;
  readonly builtIn: boolean;
  readonly readOnly: boolean;
  readonly sourceOrigin: 'workspace' | 'imported' | 'builtin';
  readonly sourceDir?: string;
  readonly defaultHarness: HarnessId;
  readonly runtimeEpochSha256: string;
  readonly manifest: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly modelTier: ModelTier;
    readonly harnessModels?: {
      readonly agy?: string;
      readonly 'claude-code'?: string;
    };
    readonly passiveModels?: PassiveModelsConfig;
    readonly defaultHarness?: HarnessId;
    readonly defaultModel?: string;
    readonly defaultEffort?: EffortLevel;
    readonly ultracode?: boolean;
    readonly fastMode?: boolean;
    readonly fallbackModels?: readonly string[];
    readonly defaultPermissionMode?: SessionPermissionMode;
    readonly mainAgent?: boolean;
    readonly subagent?: boolean;
    readonly mbotControlEnabled?: boolean;
    readonly guideOnly?: boolean;
    readonly internalOnly?: boolean;
    readonly nativeTools: readonly string[];
    readonly skills: readonly string[];
    readonly mcpServers: readonly string[];
    readonly tags?: readonly string[];
  };
  readonly soulMarkdown: string;
  readonly mcpConfig: {
    readonly servers: Readonly<Record<string, PartnerMcpServerDefinition>>;
  };
  readonly mountedSkills: readonly PartnerSkillSummary[];
}

export interface UpsertPartnerInput {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly defaultHarness?: HarnessId;
  readonly modelTier: ModelTier;
  readonly harnessModels?: {
    readonly agy?: string | null;
    readonly 'claude-code'?: string | null;
  } | null;
  readonly passiveModels?: PassiveModelsConfig | null;
  readonly defaultModel?: string | null;
  readonly defaultEffort?: EffortLevel | null;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly fallbackModels?: readonly string[];
  readonly defaultPermissionMode?: SessionPermissionMode | null;
  readonly mainAgent?: boolean;
  readonly subagent?: boolean;
  readonly mbotControlEnabled?: boolean;
  readonly guideOnly?: boolean;
  readonly internalOnly?: boolean;
  readonly nativeTools: readonly string[];
  readonly soulMarkdown: string;
  readonly mcpConfig?: {
    readonly servers: Readonly<Record<string, PartnerMcpServerDefinition>>;
  };
  readonly skills?: readonly string[];
  readonly tags?: readonly string[];
}

export const UpsertPartnerInputSchema = z.object({
  id: PartnerIdSchema.optional(),
  name: z.string().trim().min(1),
  description: z.string(),
  defaultHarness: HarnessIdSchema.optional(),
  modelTier: ModelTierSchema,
  harnessModels: z
    .object({
      agy: z.string().nullable().optional(),
      'claude-code': z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  passiveModels: PassiveModelsConfigSchema.nullable().optional(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: EffortLevelSchema.nullable().optional(),
  ultracode: z.boolean().optional(),
  fastMode: z.boolean().optional(),
  fallbackModels: z.array(z.string().trim().min(1)).optional(),
  defaultPermissionMode: SessionPermissionModeSchema.nullable().optional(),
  mainAgent: z.boolean().optional(),
  subagent: z.boolean().optional(),
  mbotControlEnabled: z.boolean().optional(),
  guideOnly: z.boolean().optional(),
  internalOnly: z.boolean().optional(),
  nativeTools: z.array(z.string().trim().min(1)),
  soulMarkdown: z.string().refine((value) => value.trim().length > 0, {
    message: 'soulMarkdown must not be empty.',
  }),
  mcpConfig: PartnerMcpConfigSchema.optional(),
  skills: z.array(z.string().trim().min(1)).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
});

export interface DeletePartnerResult {
  readonly deleted: boolean;
  readonly partnerId: string;
  readonly deletedId: string;
}

// ---------------------------------------------------------------------------
// Smart Routes Contracts
// ---------------------------------------------------------------------------

export const SMART_ROUTE_STRATEGIES = ['auto', 'ordered'] as const;
export const SmartRouteStrategySchema = z.enum(SMART_ROUTE_STRATEGIES);
export type SmartRouteStrategy = z.infer<typeof SmartRouteStrategySchema>;

export const SMART_ROUTE_PRIORITY_PRESETS = ['speed', 'balanced', 'quality'] as const;
export const SmartRoutePriorityPresetSchema = z.enum(SMART_ROUTE_PRIORITY_PRESETS);
export type SmartRoutePriorityPreset = z.infer<typeof SmartRoutePriorityPresetSchema>;

export const SMART_ROUTE_SOURCE_TIERS = ['primary', 'secondary', 'fallback'] as const;
export const SmartRouteSourceTierSchema = z.enum(SMART_ROUTE_SOURCE_TIERS);
export type SmartRouteSourceTier = z.infer<typeof SmartRouteSourceTierSchema>;

export const SmartRouteSourceSchema = z.object({
  engine: HarnessIdSchema,
  providerId: z.string().trim().min(1).optional(),
  providerName: z.string().trim().min(1).optional(),
  modelId: z.string().trim().min(1),
  label: z.string().trim().min(1).optional(),
  effortLevel: EffortLevelSchema.optional(),
  tier: SmartRouteSourceTierSchema.optional(),
  weight: z.number().int().min(1).max(100).optional(),
});

export type SmartRouteSource = z.infer<typeof SmartRouteSourceSchema>;

export interface SmartRouteDryRunAccountSummary {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly remainingPercent?: number | null;
}

export interface SmartRouteDryRunSkippedSource {
  readonly sourceKey: string;
  readonly engine: HarnessId;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly tier: SmartRouteSourceTier;
  readonly reason: string;
}

export interface SmartRouteDryRunResult {
  readonly routeId: string;
  readonly strategy: SmartRouteStrategy;
  readonly priorityPreset?: SmartRoutePriorityPreset;
  readonly selectedSource: SmartRouteSource | null;
  readonly selectedTier?: SmartRouteSourceTier;
  readonly selectedAccount?: SmartRouteDryRunAccountSummary;
  readonly skippedSources: readonly SmartRouteDryRunSkippedSource[];
  readonly selectionReason?: string;
  readonly explanation: string;
}

export const SmartRouteRecordSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  strategy: SmartRouteStrategySchema,
  priorityPreset: SmartRoutePriorityPresetSchema.optional(),
  sources: z.array(SmartRouteSourceSchema).min(0),
  updatedAt: z.string().min(1),
});

export type SmartRouteRecord = z.infer<typeof SmartRouteRecordSchema>;

export const UpsertSmartRouteInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  strategy: SmartRouteStrategySchema.optional(),
  priorityPreset: SmartRoutePriorityPresetSchema.optional(),
  sources: z.array(SmartRouteSourceSchema).min(1),
});

export type UpsertSmartRouteInput = z.input<typeof UpsertSmartRouteInputSchema>;
