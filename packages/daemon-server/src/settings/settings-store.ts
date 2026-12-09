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
  DEFAULT_IDLE_RELEASE_SETTINGS,
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  UpdateWorkbenchSettingsInputSchema,
  normalizeAllowedDomains,
  normalizePublicBaseUrl,
  type RemoteAccessSettings,
  type UpdateRemoteAccessSettingsInput,
  type UpdateWorkbenchSettingsInput,
  type WorkbenchSettings,
} from '../contracts.ts';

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
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
      sidebarShortcuts: { ...DEFAULT_SIDEBAR_SHORTCUTS },
      idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS },
      remoteAccess: cloneRemoteAccessSettings(DEFAULT_REMOTE_ACCESS_SETTINGS),
      updatedAt: new Date().toISOString(),
    };
  }

  get filePath(): string {
    return this.#filePath;
  }

  getSettings(): WorkbenchSettings {
    if (!fs.existsSync(this.#filePath)) {
      return cloneSettings(this.#defaults);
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
    return mergeSettings(base, parsedPatch, updatedAt);
  }

  updateSettings(input: UpdateWorkbenchSettingsInput): WorkbenchSettings {
    const patch = UpdateWorkbenchSettingsInputSchema.parse(input);
    const current = this.getSettings();
    const next = mergeSettings(current, patch, new Date().toISOString());
    this.writeAtomic(next);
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
    defaultStartupModel:
      patch.defaultStartupModel !== undefined ? patch.defaultStartupModel : (base.defaultStartupModel ?? null),
    defaultAuxModel:
      patch.defaultAuxModel !== undefined ? patch.defaultAuxModel : (base.defaultAuxModel ?? null),
    defaultPassiveModels: mergeDefaultPassiveModels(base.defaultPassiveModels, patch.defaultPassiveModels),
    sidebarShortcuts: {
      partners: patch.sidebarShortcuts?.partners ?? base.sidebarShortcuts.partners,
      importSession: patch.sidebarShortcuts?.importSession ?? base.sidebarShortcuts.importSession,
      routines: patch.sidebarShortcuts?.routines ?? base.sidebarShortcuts.routines,
    },
    idleRelease: {
      primaryMinutes: patch.idleRelease?.primaryMinutes ?? base.idleRelease.primaryMinutes,
      automatedMinutes: patch.idleRelease?.automatedMinutes ?? base.idleRelease.automatedMinutes,
      companionMinutes: patch.idleRelease?.companionMinutes ?? base.idleRelease.companionMinutes,
      maxIdleResident: patch.idleRelease?.maxIdleResident ?? base.idleRelease.maxIdleResident,
    },
    remoteAccess: mergeRemoteAccessSettings(base.remoteAccess, patch.remoteAccess),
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
    idleRelease: { ...settings.idleRelease },
    remoteAccess: cloneRemoteAccessSettings(settings.remoteAccess),
  };
}
