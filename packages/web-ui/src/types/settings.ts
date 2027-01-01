/**
 * Purpose: Frozen Phase 5 workbench settings and writable Partner detail/CRUD contracts for @multiagent/web-ui.
 * Context: Mirrors daemon-server /api/settings and /api/partners/:id/detail endpoints with safe defaults for legacy mocks.
 * Exports/Usage: Re-exported via src/types/index.ts for daemonClient, daemonStorePhase5, sidebar, and settings views.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

import { PERMISSION_MODES, type EffortLevel, type PermissionMode } from './engines.ts';
import type { ModelTier } from './index.ts';
import type { AvatarHue } from './media.ts';
import type { PartnerSkillGrant } from './phase7.ts';
import {
  createDefaultCallbackSettings,
  mergeCallbackSettings,
  normalizeCallbackSettings,
  type CallbackSettings,
  type UpdateCallbackSettingsInput,
} from './callbacks.ts';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  mergeRemoteAccessSettings,
  normalizeRemoteAccessSettings,
  type RemoteAccessSettings,
  type UpdateRemoteAccessSettingsInput,
} from './remoteAccess.ts';

export * from './callbacks.ts';
export * from './remoteAccess.ts';

export const UI_LOCALES = ['system', 'zh-CN', 'en-US'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];
export type PermissionPolicyMode = 'auto-allow' | 'ask';
export type SettingsTabId = 'general' | 'engines' | 'partners' | 'capabilities' | 'imports' | 'routines' | 'usage' | 'callbacks' | 'remote' | 'daemon';
export type PartnerSourceOrigin = 'workspace' | 'imported' | 'builtin';

export interface PassiveModelsConfig {
  readonly agy?: ModelTier | null;
  readonly 'claude-code'?: string | null;
}

export interface SidebarShortcutsConfig {
  readonly partners: boolean;
  readonly importSession: boolean;
  readonly routines: boolean;
}

export interface IdleReleaseSettings {
  readonly primaryMinutes: number;
  readonly automatedMinutes: number;
  readonly companionMinutes: number;
  readonly maxIdleResident: number;
}

export type ContextRollover = { readonly claudeProfile: 'compact' | 'balanced' | 'extended' };

export interface WorkbenchSettings {
  readonly defaultCwd: string;
  readonly permissionPolicy: PermissionPolicyMode;
  readonly defaultTaskPermissionMode: PermissionMode;
  readonly defaultPartnerPermissionMode: PermissionMode;
  readonly defaultHarness: 'agy' | 'claude-code';
  readonly defaultStartupModel?: string | null;
  readonly defaultAuxModel?: string | null;
  readonly defaultCompanionModel?: string | null;
  readonly defaultMemoryCurationModel?: string | null;
  readonly defaultPassiveModels?: PassiveModelsConfig | null;
  readonly sidebarShortcuts: SidebarShortcutsConfig;
  readonly contextRollover?: ContextRollover;
  readonly idleRelease: IdleReleaseSettings;
  readonly remoteAccess: RemoteAccessSettings;
  readonly callbacks: CallbackSettings;
  readonly locale?: UiLocale;
  readonly updatedAt: string;
}

export interface UpdateWorkbenchSettingsInput {
  readonly defaultCwd?: string;
  readonly permissionPolicy?: PermissionPolicyMode;
  readonly defaultTaskPermissionMode?: PermissionMode;
  readonly defaultPartnerPermissionMode?: PermissionMode;
  readonly defaultHarness?: 'agy' | 'claude-code';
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
  readonly sourceOrigin: PartnerSourceOrigin;
  readonly sourceDir?: string;
  readonly defaultHarness: 'agy' | 'claude-code';
  readonly runtimeEpochSha256: string;
  readonly manifest: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly modelTier: 'flash_lite' | 'flash' | 'pro' | 'inherit';
    readonly harnessModels?: {
      readonly agy?: string;
      readonly 'claude-code'?: string;
    };
    readonly passiveModels?: PassiveModelsConfig;
    readonly nativeTools: readonly string[];
    readonly skills: readonly string[];
    readonly mcpServers: readonly string[];
    readonly tags?: readonly string[];
    readonly mainAgent?: boolean;
    readonly subagent?: boolean;
    readonly defaultHarness?: 'agy' | 'claude-code';
    readonly defaultModel?: string;
    readonly defaultEffort?: EffortLevel;
    readonly ultracode?: boolean;
    readonly fastMode?: boolean;
    readonly fallbackModels?: readonly string[];
    readonly defaultPermissionMode?: PermissionMode;
    readonly skillGrants?: Readonly<Record<string, PartnerSkillGrant>>;
    readonly delegatesTo?: readonly string[];
    readonly mbotControlEnabled?: boolean;
    readonly guideOnly?: boolean;
    readonly internalOnly?: boolean;
    readonly avatar?: string | null;
    readonly avatarColor?: AvatarHue | null;
  };
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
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
  readonly defaultHarness?: 'agy' | 'claude-code';
  readonly modelTier: 'flash_lite' | 'flash' | 'pro' | 'inherit';
  readonly harnessModels?: {
    readonly agy?: string;
    readonly 'claude-code'?: string;
  };
  readonly passiveModels?: PassiveModelsConfig | null;
  readonly nativeTools: readonly string[];
  readonly soulMarkdown: string;
  readonly mcpConfig?: {
    readonly servers: Readonly<Record<string, PartnerMcpServerDefinition>>;
  };
  readonly skills?: readonly string[];
  readonly tags?: readonly string[];
  readonly mainAgent?: boolean;
  readonly subagent?: boolean;
  readonly defaultModel?: string | null;
  readonly defaultEffort?: EffortLevel | null;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly fallbackModels?: readonly string[];
  readonly defaultPermissionMode?: PermissionMode;
  readonly skillGrants?: Readonly<Record<string, PartnerSkillGrant>>;
  readonly delegatesTo?: readonly string[];
  readonly mbotControlEnabled?: boolean;
  readonly guideOnly?: boolean;
  readonly internalOnly?: boolean;
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
}

export type UpsertPartnerWithGrantsInput = UpsertPartnerInput;

export const DEFAULT_SIDEBAR_SHORTCUTS: SidebarShortcutsConfig = {
  partners: false,
  importSession: false,
  routines: false,
};

export const IDLE_RELEASE_MAX_MINUTES = 1440;
export const IDLE_RELEASE_MAX_RESIDENT = 64;

export const DEFAULT_IDLE_RELEASE_SETTINGS: IdleReleaseSettings = {
  primaryMinutes: 15,
  automatedMinutes: 3,
  companionMinutes: 5,
  maxIdleResident: 8,
};

const VALID_MODEL_TIERS: readonly ModelTier[] = ['flash_lite', 'flash', 'pro', 'inherit'];

function normalizeIdleBoundInt(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.min(max, Math.round(raw));
}

export function normalizeIdleReleaseSettings(raw: unknown): IdleReleaseSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_IDLE_RELEASE_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const defs = DEFAULT_IDLE_RELEASE_SETTINGS;
  return {
    primaryMinutes: normalizeIdleBoundInt(obj.primaryMinutes, defs.primaryMinutes, IDLE_RELEASE_MAX_MINUTES),
    automatedMinutes: normalizeIdleBoundInt(obj.automatedMinutes, defs.automatedMinutes, IDLE_RELEASE_MAX_MINUTES),
    companionMinutes: normalizeIdleBoundInt(obj.companionMinutes, defs.companionMinutes, IDLE_RELEASE_MAX_MINUTES),
    maxIdleResident: normalizeIdleBoundInt(obj.maxIdleResident, defs.maxIdleResident, IDLE_RELEASE_MAX_RESIDENT),
  };
}

export function mergeIdleReleaseSettings(
  current: IdleReleaseSettings,
  patch?: Partial<IdleReleaseSettings>,
): IdleReleaseSettings {
  if (!patch || typeof patch !== 'object') return { ...current };
  return {
    primaryMinutes: patch.primaryMinutes !== undefined ? normalizeIdleBoundInt(patch.primaryMinutes, current.primaryMinutes, IDLE_RELEASE_MAX_MINUTES) : current.primaryMinutes,
    automatedMinutes: patch.automatedMinutes !== undefined ? normalizeIdleBoundInt(patch.automatedMinutes, current.automatedMinutes, IDLE_RELEASE_MAX_MINUTES) : current.automatedMinutes,
    companionMinutes: patch.companionMinutes !== undefined ? normalizeIdleBoundInt(patch.companionMinutes, current.companionMinutes, IDLE_RELEASE_MAX_MINUTES) : current.companionMinutes,
    maxIdleResident: patch.maxIdleResident !== undefined ? normalizeIdleBoundInt(patch.maxIdleResident, current.maxIdleResident, IDLE_RELEASE_MAX_RESIDENT) : current.maxIdleResident,
  };
}

function isPermissionModeValue(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

function isModelTierValue(value: unknown): value is ModelTier {
  return typeof value === 'string' && (VALID_MODEL_TIERS as readonly string[]).includes(value);
}

function normalizeOptionalModelId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizePassiveModelsConfig(raw: unknown): PassiveModelsConfig | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const agy = obj.agy === null ? null : isModelTierValue(obj.agy) ? obj.agy : undefined;
  const claudeCode = normalizeOptionalModelId(obj['claude-code']);
  return {
    ...(agy !== undefined ? { agy } : {}),
    ...(claudeCode !== undefined ? { 'claude-code': claudeCode } : {}),
  };
}

export function mergePassiveModelsConfig(
  base: PassiveModelsConfig | null | undefined,
  patch: PassiveModelsConfig | null | undefined,
): PassiveModelsConfig | null {
  if (patch === null) return null;
  if (patch === undefined) return base ? { ...base } : null;
  const nextAgy = patch.agy !== undefined ? patch.agy : base?.agy;
  const rawClaude = patch['claude-code'] !== undefined ? patch['claude-code'] : base?.['claude-code'];
  const nextClaude = normalizeOptionalModelId(rawClaude);
  return {
    ...(nextAgy !== undefined ? { agy: nextAgy } : {}),
    ...(nextClaude !== undefined ? { 'claude-code': nextClaude } : {}),
  };
}

function normalizeUiLocale(raw: unknown, fallback: UiLocale = 'system'): UiLocale {
  return raw === 'system' || raw === 'zh-CN' || raw === 'en-US' ? raw : fallback;
}

export function createDefaultWorkbenchSettings(): WorkbenchSettings {
  return {
    defaultCwd: '',
    permissionPolicy: 'ask',
    defaultTaskPermissionMode: 'default',
    defaultPartnerPermissionMode: 'default',
    defaultHarness: 'agy',
    defaultStartupModel: null,
    defaultAuxModel: null,
    defaultCompanionModel: null,
    defaultMemoryCurationModel: null,
    defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
    sidebarShortcuts: { ...DEFAULT_SIDEBAR_SHORTCUTS },
    contextRollover: { claudeProfile: 'balanced' },
    idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS },
    remoteAccess: { ...DEFAULT_REMOTE_ACCESS_SETTINGS, allowedDomains: [], remoteServers: [] },
    callbacks: createDefaultCallbackSettings(),
    locale: 'system',
    updatedAt: '',
  };
}

function normalizeRollover(raw: unknown): ContextRollover {
  const profile = (raw as Partial<ContextRollover> | null)?.claudeProfile;
  return { claudeProfile: profile === 'compact' || profile === 'extended' ? profile : 'balanced' };
}
function normalizeShortcuts(raw: unknown): SidebarShortcutsConfig {
  const value = (raw ?? {}) as Partial<SidebarShortcutsConfig>;
  return { partners: Boolean(value.partners), importSession: Boolean(value.importSession), routines: Boolean(value.routines) };
}
function normalizePermissions(obj: Record<string, unknown>) {
  const permissionPolicy: PermissionPolicyMode = obj.permissionPolicy === 'auto-allow' ? 'auto-allow' : 'ask';
  const legacyPermMode: PermissionMode = permissionPolicy === 'auto-allow' ? 'bypass' : 'default';
  return {
    permissionPolicy,
    defaultTaskPermissionMode: isPermissionModeValue(obj.defaultTaskPermissionMode)
      ? obj.defaultTaskPermissionMode
      : legacyPermMode,
    defaultPartnerPermissionMode: isPermissionModeValue(obj.defaultPartnerPermissionMode)
      ? obj.defaultPartnerPermissionMode
      : legacyPermMode,
  };
}
export function normalizeWorkbenchSettings(raw: unknown): WorkbenchSettings {
  const fallback = createDefaultWorkbenchSettings();
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Record<string, unknown>;
  const startupModel = normalizeOptionalModelId(obj.defaultStartupModel);
  const auxModel = normalizeOptionalModelId(obj.defaultAuxModel);
  const companionModel = normalizeOptionalModelId(obj.defaultCompanionModel);
  const memoryCurationModel = normalizeOptionalModelId(obj.defaultMemoryCurationModel);
  const passiveModels = normalizePassiveModelsConfig(obj.defaultPassiveModels);

  return {
    defaultCwd: typeof obj.defaultCwd === 'string' ? obj.defaultCwd : fallback.defaultCwd,
    ...normalizePermissions(obj),
    defaultHarness: obj.defaultHarness === 'claude-code' ? 'claude-code' : 'agy',
    defaultStartupModel: startupModel !== undefined ? startupModel : fallback.defaultStartupModel,
    defaultAuxModel: auxModel !== undefined ? auxModel : fallback.defaultAuxModel,
    defaultCompanionModel: companionModel !== undefined ? companionModel : fallback.defaultCompanionModel,
    defaultMemoryCurationModel: memoryCurationModel !== undefined ? memoryCurationModel : fallback.defaultMemoryCurationModel,
    defaultPassiveModels: passiveModels !== undefined ? passiveModels : fallback.defaultPassiveModels,
    sidebarShortcuts: normalizeShortcuts(obj.sidebarShortcuts),
    contextRollover: normalizeRollover(obj.contextRollover),
    idleRelease: normalizeIdleReleaseSettings(obj.idleRelease),
    remoteAccess: normalizeRemoteAccessSettings(obj.remoteAccess),
    callbacks: normalizeCallbackSettings(obj.callbacks),
    locale: normalizeUiLocale(obj.locale),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
  };
}

function mergePermissions(current: WorkbenchSettings, patch: UpdateWorkbenchSettingsInput) {
  const legacyModeFromPatch: PermissionMode | undefined =
    patch.permissionPolicy !== undefined
      ? (patch.permissionPolicy === 'auto-allow' ? 'bypass' : 'default')
      : undefined;
  const nextTaskPerm = patch.defaultTaskPermissionMode ?? legacyModeFromPatch ?? current.defaultTaskPermissionMode;
  const nextPartnerPerm =
    patch.defaultPartnerPermissionMode ?? legacyModeFromPatch ?? current.defaultPartnerPermissionMode;
  const nextPolicy: PermissionPolicyMode =
    patch.permissionPolicy ??
    (patch.defaultTaskPermissionMode !== undefined
      ? (patch.defaultTaskPermissionMode === 'bypass' ? 'auto-allow' : 'ask')
      : current.permissionPolicy);
  return { permissionPolicy: nextPolicy, defaultTaskPermissionMode: nextTaskPerm, defaultPartnerPermissionMode: nextPartnerPerm };
}
function mergeModels(current: WorkbenchSettings, patch: UpdateWorkbenchSettingsInput) {
  const pick = (value: string | null | undefined, fallback?: string | null) =>
    value === undefined ? fallback ?? null : normalizeOptionalModelId(value) ?? null;
  return {
    defaultStartupModel: pick(patch.defaultStartupModel, current.defaultStartupModel),
    defaultAuxModel: pick(patch.defaultAuxModel, current.defaultAuxModel),
    defaultCompanionModel: pick(patch.defaultCompanionModel, current.defaultCompanionModel),
    defaultMemoryCurationModel: pick(patch.defaultMemoryCurationModel, current.defaultMemoryCurationModel),
  };
}
function mergeShortcuts(current: SidebarShortcutsConfig, patch?: Partial<SidebarShortcutsConfig>) {
  if (!patch) return current;
  return { partners: patch.partners ?? current.partners, importSession: patch.importSession ?? current.importSession,
    routines: patch.routines ?? current.routines };
}
export function mergeWorkbenchSettings(current: WorkbenchSettings, patch: UpdateWorkbenchSettingsInput): WorkbenchSettings {
  return {
    defaultCwd: patch.defaultCwd !== undefined ? patch.defaultCwd : current.defaultCwd,
    ...mergePermissions(current, patch),
    ...mergeModels(current, patch),
    sidebarShortcuts: mergeShortcuts(current.sidebarShortcuts, patch.sidebarShortcuts),
    defaultHarness: patch.defaultHarness ?? current.defaultHarness,
    defaultPassiveModels: mergePassiveModelsConfig(current.defaultPassiveModels, patch.defaultPassiveModels),
    contextRollover: normalizeRollover(patch.contextRollover ?? current.contextRollover),
    idleRelease: mergeIdleReleaseSettings(current.idleRelease, patch.idleRelease),
    remoteAccess: mergeRemoteAccessSettings(current.remoteAccess, patch.remoteAccess),
    callbacks: mergeCallbackSettings(current.callbacks, patch.callbacks),
    locale: patch.locale !== undefined ? normalizeUiLocale(patch.locale, current.locale ?? 'system') : (current.locale ?? 'system'),
    updatedAt: new Date().toISOString(),
  };
}

export const CLAUDE_PROVIDER_KINDS = [
  'anthropic-official',
  'anthropic-compatible',
  'new-api',
  'sub2api',
  'custom',
] as const;
export type ClaudeProviderKind = (typeof CLAUDE_PROVIDER_KINDS)[number];

export interface ClaudeProviderModelEntry {
  readonly id: string;
  readonly displayName?: string;
  readonly nameExplicit?: boolean;
  readonly enabled: boolean;
  readonly source?: string;
}

export interface ClaudeModelSlots {
  readonly defaultModel?: string;
  readonly defaultName?: string;
  readonly fableModel?: string;
  readonly fableName?: string;
  readonly opusModel?: string;
  readonly opusName?: string;
  readonly sonnetModel?: string;
  readonly sonnetName?: string;
  readonly haikuModel?: string;
  readonly haikuName?: string;
  readonly subagentModel?: string;
  readonly subagentName?: string;
  readonly maxContextTokens?: string | number;
}

export interface ClaudeProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly providerKind: ClaudeProviderKind;
  readonly source?: string;
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly modelSlots?: ClaudeModelSlots;
  readonly models?: readonly ClaudeProviderModelEntry[];
  readonly websiteUrl?: string;
  readonly updatedAt?: string;
}

export interface ClaudeProvidersSnapshot {
  readonly providers: ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
}

export interface FetchClaudeProviderModelsInput {
  readonly providerKind?: ClaudeProviderKind;
  readonly baseUrl: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
}

export interface FetchClaudeProviderModelsResult {
  readonly models: ClaudeProviderModelEntry[];
}

declare module './engines.ts' {
  export interface EngineRuntimeStatus {
    readonly quotaStale?: boolean;
    readonly quotaError?: string;
    readonly quotaUpdatedAt?: string;
  }
}

