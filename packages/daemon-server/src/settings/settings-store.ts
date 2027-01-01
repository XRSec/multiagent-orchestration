/**
 * Purpose: Atomic JSON persistence store for Workbench global settings (.mbot/settings.json).
 * Context: Persists defaultCwd, permissionPolicy, defaultHarness, and sidebarShortcuts across daemon restarts.
 * Exports/Usage: Export WorkbenchSettingsStore and WorkbenchSettingsStoreOptions from './settings-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and ../contracts.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  PassiveModelsConfig,
  PermissionPolicy,
  SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';
import {
  DEFAULT_CALLBACK_SETTINGS,
  DEFAULT_CASTOR_MCP_URL,
  DEFAULT_IDLE_RELEASE_SETTINGS,
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  UpdateWorkbenchSettingsInputSchema,
  normalizeAllowedDomains,
  normalizePublicBaseUrl,
  type CallbackChannelConfig,
  type CallbackSettings,
  type CastorCallbackConfig,
  type RemoteAccessSettings,
  type UpdateCallbackSettingsInput,
  type UpdateRemoteAccessSettingsInput,
  type UpdateWorkbenchSettingsInput,
  type WorkbenchSettings,
} from '../contracts.ts';
import { setDaemonLocale } from '../i18n/index.ts';

export interface WorkbenchSettingsStoreOptions {
  stateDir: string;
  workspaceRoot: string;
  defaultPermissionPolicy?: PermissionPolicy;
}

const DEFAULT_SIDEBAR_SHORTCUTS = {
  partners: false,
  importSession: false,
  routines: false,
} as const;

function legacyPolicyToPermissionMode(policy?: PermissionPolicy): SessionPermissionMode {
  return policy === 'auto-allow' ? 'bypass' : 'default';
}

export class WorkbenchSettingsStore {
  readonly #filePath: string;
  readonly #defaults: WorkbenchSettings;

  constructor(options: WorkbenchSettingsStoreOptions) {
    this.#filePath = path.join(path.resolve(options.stateDir), 'settings.json');
    const defaultPolicy = options.defaultPermissionPolicy ?? 'ask';
    const defaultMode = legacyPolicyToPermissionMode(defaultPolicy);
    this.#defaults = {
      defaultCwd: path.resolve(options.workspaceRoot),
      permissionPolicy: defaultPolicy,
      defaultTaskPermissionMode: defaultMode,
      defaultPartnerPermissionMode: defaultMode,
      defaultHarness: 'agy',
      defaultStartupModel: null,
      defaultAuxModel: null,
      defaultCompanionModel: null,
      defaultMemoryCurationModel: null,
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
      sidebarShortcuts: { ...DEFAULT_SIDEBAR_SHORTCUTS },
      contextRollover: { claudeProfile: 'balanced' },
      idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS },
      remoteAccess: cloneRemoteAccessSettings(DEFAULT_REMOTE_ACCESS_SETTINGS),
      callbacks: cloneCallbackSettings(DEFAULT_CALLBACK_SETTINGS),
      locale: 'system',
      updatedAt: new Date().toISOString(),
    };
  }

  get filePath(): string {
    return this.#filePath;
  }

  getSettings(): WorkbenchSettings {
    if (!fs.existsSync(this.#filePath)) {
      const cloned = cloneSettings(this.#defaults);
      setDaemonLocale(cloned.locale ?? 'system');
      return cloned;
    }
    const raw = fs.readFileSync(this.#filePath, 'utf8');
    const parsedJson = JSON.parse(raw) as unknown;
    const rawRecord =
      typeof parsedJson === 'object' && parsedJson !== null && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>)
        : {};
    const parsedPatch = UpdateWorkbenchSettingsInputSchema.parse(rawRecord);
    const updatedAt =
      typeof rawRecord.updatedAt === 'string' && rawRecord.updatedAt.trim().length > 0
        ? rawRecord.updatedAt
        : this.#defaults.updatedAt;
    const base =
      parsedPatch.permissionPolicy !== undefined
        ? {
            ...this.#defaults,
            defaultTaskPermissionMode: legacyPolicyToPermissionMode(parsedPatch.permissionPolicy),
            defaultPartnerPermissionMode: legacyPolicyToPermissionMode(parsedPatch.permissionPolicy),
          }
        : this.#defaults;
    const merged = mergeSettings(base, parsedPatch, updatedAt);
    setDaemonLocale(merged.locale ?? 'system');
    return merged;
  }

  updateSettings(input: UpdateWorkbenchSettingsInput): WorkbenchSettings {
    const patch = UpdateWorkbenchSettingsInputSchema.parse(input);
    const current = this.getSettings();
    const next = mergeSettings(current, patch, new Date().toISOString());
    this.writeAtomic(next);
    setDaemonLocale(next.locale ?? 'system');
    return next;
  }

  private writeAtomic(settings: WorkbenchSettings): void {
    const dir = path.dirname(this.#filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, this.#filePath);
  }
}

function mergeDefaultPassiveModels(
  base: PassiveModelsConfig | null | undefined,
  patch: PassiveModelsConfig | null | undefined,
): PassiveModelsConfig | null {
  if (patch === null) return null;
  if (patch === undefined) return base ? { ...base } : null;
  const nextAgy = patch.agy !== undefined ? patch.agy : base?.agy;
  const nextClaude = patch['claude-code'] !== undefined ? patch['claude-code'] : base?.['claude-code'];
  return {
    ...(nextAgy !== undefined ? { agy: nextAgy } : {}),
    ...(nextClaude !== undefined ? { 'claude-code': nextClaude } : {}),
  };
}

function mergeModelSettings(base: WorkbenchSettings, patch: UpdateWorkbenchSettingsInput) {
  return {
    defaultStartupModel:
      patch.defaultStartupModel !== undefined ? patch.defaultStartupModel : (base.defaultStartupModel ?? null),
    defaultAuxModel:
      patch.defaultAuxModel !== undefined ? patch.defaultAuxModel : (base.defaultAuxModel ?? null),
    defaultCompanionModel:
      patch.defaultCompanionModel !== undefined ? patch.defaultCompanionModel : (base.defaultCompanionModel ?? null),
    defaultMemoryCurationModel:
      patch.defaultMemoryCurationModel !== undefined
        ? patch.defaultMemoryCurationModel
        : (base.defaultMemoryCurationModel ?? null),
    defaultPassiveModels: mergeDefaultPassiveModels(base.defaultPassiveModels, patch.defaultPassiveModels),
  };
}

function mergeRuntimeSettings(base: WorkbenchSettings, patch: UpdateWorkbenchSettingsInput) {
  return {
    sidebarShortcuts: {
      partners: patch.sidebarShortcuts?.partners ?? base.sidebarShortcuts.partners,
      importSession: patch.sidebarShortcuts?.importSession ?? base.sidebarShortcuts.importSession,
      routines: patch.sidebarShortcuts?.routines ?? base.sidebarShortcuts.routines,
    },
    contextRollover: { claudeProfile: patch.contextRollover?.claudeProfile ?? base.contextRollover?.claudeProfile ?? 'balanced' },
    idleRelease: {
      primaryMinutes: patch.idleRelease?.primaryMinutes ?? base.idleRelease.primaryMinutes,
      automatedMinutes: patch.idleRelease?.automatedMinutes ?? base.idleRelease.automatedMinutes,
      companionMinutes: patch.idleRelease?.companionMinutes ?? base.idleRelease.companionMinutes,
      maxIdleResident: patch.idleRelease?.maxIdleResident ?? base.idleRelease.maxIdleResident,
    },
  };
}

function mergeSettings(
  base: WorkbenchSettings,
  patch: UpdateWorkbenchSettingsInput,
  updatedAt: string,
): WorkbenchSettings {
  return {
    defaultCwd: patch.defaultCwd !== undefined ? patch.defaultCwd : base.defaultCwd,
    permissionPolicy: patch.permissionPolicy ?? base.permissionPolicy,
    defaultTaskPermissionMode: patch.defaultTaskPermissionMode ?? base.defaultTaskPermissionMode,
    defaultPartnerPermissionMode: patch.defaultPartnerPermissionMode ?? base.defaultPartnerPermissionMode,
    defaultHarness: patch.defaultHarness ?? base.defaultHarness,
    ...mergeModelSettings(base, patch),
    ...mergeRuntimeSettings(base, patch),
    remoteAccess: mergeRemoteAccessSettings(base.remoteAccess, patch.remoteAccess),
    callbacks: mergeCallbackSettings(base.callbacks, patch.callbacks),
    locale: patch.locale ?? base.locale ?? 'system',
    updatedAt,
  };
}

function mergeRemoteAccessSettings(
  base: RemoteAccessSettings | undefined,
  patch: UpdateRemoteAccessSettingsInput | undefined,
): RemoteAccessSettings {
  const current = base ?? DEFAULT_REMOTE_ACCESS_SETTINGS;
  return {
    listenPort: patch?.listenPort ?? current.listenPort,
    bindHost: patch?.bindHost ?? current.bindHost,
    allowedDomains:
      patch?.allowedDomains !== undefined
        ? normalizeAllowedDomains(patch.allowedDomains)
        : normalizeAllowedDomains(current.allowedDomains),
    publicBaseUrl:
      patch?.publicBaseUrl !== undefined
        ? normalizePublicBaseUrl(patch.publicBaseUrl)
        : normalizePublicBaseUrl(current.publicBaseUrl),
    password: patch?.password !== undefined ? patch.password : current.password,
    connectionMode: patch?.connectionMode ?? current.connectionMode,
    remoteServers:
      patch?.remoteServers !== undefined
        ? patch.remoteServers.map((server) => ({ ...server }))
        : current.remoteServers.map((server) => ({ ...server })),
  };
}

function cloneRemoteAccessSettings(settings: RemoteAccessSettings | undefined): RemoteAccessSettings {
  const current = settings ?? DEFAULT_REMOTE_ACCESS_SETTINGS;
  return {
    ...current,
    allowedDomains: [...current.allowedDomains],
    remoteServers: current.remoteServers.map((server) => ({ ...server })),
  };
}

function cloneSettings(settings: WorkbenchSettings): WorkbenchSettings {
  return {
    ...settings,
    ...(settings.defaultPassiveModels !== undefined
      ? { defaultPassiveModels: settings.defaultPassiveModels ? { ...settings.defaultPassiveModels } : null }
      : {}),
    sidebarShortcuts: { ...settings.sidebarShortcuts },
    contextRollover: { claudeProfile: settings.contextRollover?.claudeProfile ?? 'balanced' },
    idleRelease: { ...settings.idleRelease },
    remoteAccess: cloneRemoteAccessSettings(settings.remoteAccess),
    callbacks: cloneCallbackSettings(settings.callbacks),
  };
}

function normalizeOptionalNonNegativeInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

function normalizeCastorConfig(
  base: CastorCallbackConfig,
  patch: Partial<CastorCallbackConfig> | undefined,
): CastorCallbackConfig {
  const rawUrl = (patch?.mcpUrl ?? base.mcpUrl).trim();
  const rawChatId = patch?.defaultChatId === undefined ? base.defaultChatId : patch.defaultChatId;
  const trimmedChatId = typeof rawChatId === 'string' ? rawChatId.trim() || null : null;
  const rawAccount = patch?.defaultAccountIndex === undefined ? base.defaultAccountIndex : patch.defaultAccountIndex;
  return {
    enabled: patch?.enabled ?? base.enabled,
    mcpUrl: rawUrl || DEFAULT_CASTOR_MCP_URL,
    defaultChatId: trimmedChatId,
    defaultAccountIndex: normalizeOptionalNonNegativeInt(rawAccount),
    autoFallbackOnApiMcp: patch?.autoFallbackOnApiMcp ?? base.autoFallbackOnApiMcp,
  };
}

function cloneCallbackChannel(channel: CallbackChannelConfig): CallbackChannelConfig {
  if (channel.kind === 'webhook') {
    return {
      ...channel,
      ...(channel.headers ? { headers: { ...channel.headers } } : {}),
    };
  }
  if (channel.kind === 'feishu_webhook') {
    const secret = channel.secret?.trim();
    return {
      id: channel.id,
      name: channel.name,
      kind: 'feishu_webhook',
      enabled: channel.enabled,
      webhookUrl: channel.webhookUrl,
      ...(secret ? { secret } : {}),
    };
  }
  return {
    ...channel,
    ...(channel.headers ? { headers: { ...channel.headers } } : {}),
    ...(channel.args ? { args: [...channel.args] } : {}),
    ...(channel.argsTemplate ? { argsTemplate: structuredClone(channel.argsTemplate) } : {}),
  };
}

function mergeCallbackSettings(
  base: CallbackSettings | undefined,
  patch: UpdateCallbackSettingsInput | undefined,
): CallbackSettings {
  const current = base ?? DEFAULT_CALLBACK_SETTINGS;
  const channels = patch?.channels ?? current.channels;
  return {
    enabled: patch?.enabled ?? current.enabled,
    defaultScope: patch?.defaultScope ?? current.defaultScope,
    castor: normalizeCastorConfig(current.castor, patch?.castor),
    channels: channels.map(cloneCallbackChannel),
  };
}

function cloneCallbackSettings(settings: CallbackSettings | undefined): CallbackSettings {
  const current = settings ?? DEFAULT_CALLBACK_SETTINGS;
  return {
    enabled: current.enabled,
    defaultScope: current.defaultScope,
    castor: normalizeCastorConfig(current.castor, undefined),
    channels: current.channels.map(cloneCallbackChannel),
  };
}
