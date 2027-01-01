/**
 * Purpose: Phase 5 SettingsView navigation, workbench settings persistence, and writable Partner CRUD store actions.
 * Context: Keeps daemonStore.ts modular and <= 500 lines with graceful fallbacks for legacy mock servers.
 * Exports/Usage: Import Phase5StoreActions, synthesizeFallbackPartnerDetail, and buildPhase5Actions.
 * Prerequisites: ../api/daemonClient.ts, ../types/index.ts, ./daemonSse.ts, ./storage.ts.
 */
import { DaemonApiError } from '../api/daemonClient.ts';
import { setUiLocale } from '../i18n/index.ts';
import {
  mergeWorkbenchSettings,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
  type SettingsTabId,
  type UiLocale,
  type UpdateWorkbenchSettingsInput,
  type UpsertPartnerInput,
  type WorkbenchSettings,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { writeStoredSettings } from './storage.ts';

export interface Phase5StoreActions {
  openSettings(tab?: SettingsTabId): void;
  closeSettings(): void;
  setActiveSettingsTab(tab: SettingsTabId): void;
  hydrateSettings(): Promise<WorkbenchSettings>;
  saveSettings(patch: UpdateWorkbenchSettingsInput): Promise<WorkbenchSettings>;
  fetchPartnerDetail(partnerId: string): Promise<PartnerDetailRecord | null>;
  savePartner(
    mode: 'create' | 'edit',
    input: UpsertPartnerInput,
    targetPartnerId?: string,
  ): Promise<PartnerDetailRecord>;
  removePartner(partnerId: string): Promise<void>;
}

function isDefaultPartnerAlias(partnerId: string): boolean {
  return partnerId === 'default' || partnerId === 'default-agy' || partnerId === 'default-claude';
}

function fallbackOrigin(partner: RegisteredPartnerRecord) {
  const isDefaultAlias = isDefaultPartnerAlias(partner.partnerId);
  const isBuiltIn = Boolean(partner.builtIn || partner.useDefaultAgent || isDefaultAlias);
  const readOnly = partner.readOnly ?? (isDefaultAlias || partner.useDefaultAgent ? false : isBuiltIn);
  const sourceOrigin = partner.sourceOrigin ?? (isBuiltIn ? 'builtin' : 'workspace');

  return { builtIn: isBuiltIn, readOnly, sourceOrigin } as const;
}

function accessFlags(partner: Pick<RegisteredPartnerRecord, 'mbotControlEnabled' | 'guideOnly' | 'internalOnly'>) {
  return {
    ...(partner.mbotControlEnabled !== undefined ? { mbotControlEnabled: partner.mbotControlEnabled } : {}),
    ...(partner.guideOnly !== undefined ? { guideOnly: partner.guideOnly } : {}),
    ...(partner.internalOnly !== undefined ? { internalOnly: partner.internalOnly } : {}),
  };
}

export function synthesizeFallbackPartnerDetail(
  partner: RegisteredPartnerRecord,
  cachedSoul?: string,
): PartnerDetailRecord {
  return {
    id: partner.partnerId,
    ...fallbackOrigin(partner),
    defaultHarness: partner.defaultHarness,
    runtimeEpochSha256: partner.runtimeEpochSha256,
    manifest: {
      id: partner.partnerId,
      name: partner.name,
      description: partner.description,
      modelTier: partner.modelTier,
      ...(partner.model
        ? { harnessModels: { [partner.defaultHarness]: partner.model } }
        : {}),
      nativeTools: [...partner.allowedTools],
      skills: [...partner.skills],
      mcpServers: [...partner.mcpServers],
      ...accessFlags(partner),
    },
    soulMarkdown: cachedSoul ?? partner.soulMarkdown ?? '',
    mcpConfig: { servers: {} },
    mountedSkills: partner.skills.map((name) => ({ name, relativePath: `skills/${name}` })),
  };
}

function partnerDefaults(manifest: PartnerDetailRecord['manifest'], activeModel?: string | null) {
  return {
    mainAgent: manifest.mainAgent ?? true,
    subagent: manifest.subagent ?? true,
    defaultModel: manifest.defaultModel ?? activeModel ?? null,
    defaultEffort: manifest.defaultEffort ?? null,
    ultracode: manifest.ultracode,
    ...(manifest.fastMode !== undefined ? { fastMode: manifest.fastMode } : {}),
    fallbackModels: manifest.fallbackModels ? [...manifest.fallbackModels] : undefined,
    defaultPermissionMode: manifest.defaultPermissionMode,
  };
}

function detailToRegisteredPartner(
  detail: PartnerDetailRecord,
  existing?: RegisteredPartnerRecord,
): RegisteredPartnerRecord {
  const activeModel =
    detail.manifest.defaultModel ||
    (detail.defaultHarness === 'claude-code'
      ? detail.manifest.harnessModels?.['claude-code']
      : detail.manifest.harnessModels?.agy);
  return {
    partnerId: detail.id,
    name: detail.manifest.name,
    description: detail.manifest.description,
    defaultHarness: detail.defaultHarness,
    modelTier: detail.manifest.modelTier,
    allowedTools: [...detail.manifest.nativeTools],
    skills: [...detail.manifest.skills],
    mcpServers: Object.keys(detail.mcpConfig.servers),
    runtimeEpochSha256: detail.runtimeEpochSha256,
    updatedAt: new Date().toISOString(),
    soulMarkdown: detail.soulMarkdown,
    useDefaultAgent: existing?.useDefaultAgent ?? detail.builtIn,
    agentSlug: existing?.agentSlug ?? (detail.builtIn ? null : detail.id),
    model: activeModel ?? existing?.model ?? null,
    builtIn: detail.builtIn,
    readOnly: detail.readOnly,
    sourceOrigin: detail.sourceOrigin,
    ...partnerDefaults(detail.manifest, activeModel),
    ...accessFlags(detail.manifest),
  };
}

function isValidUiLocale(value: unknown): value is UiLocale {
  return value === 'system' || value === 'zh-CN' || value === 'en-US';
}

function syncRemoteUiLocale(locale: unknown): void {
  if (!isValidUiLocale(locale)) return;
  if (typeof window !== 'undefined' || locale !== 'system') {
    setUiLocale(locale);
  }
}

function reconcileSavedSettings(
  optimistic: WorkbenchSettings,
  saved: WorkbenchSettings,
  patch: UpdateWorkbenchSettingsInput,
): WorkbenchSettings {
  const legacySavedMode = saved.permissionPolicy === 'auto-allow' ? 'bypass' : 'default';
  return {
    ...saved,
    locale: patch.locale ?? saved.locale ?? optimistic.locale,
    defaultTaskPermissionMode:
      patch.defaultTaskPermissionMode ??
      (saved.defaultTaskPermissionMode !== legacySavedMode
        ? saved.defaultTaskPermissionMode
        : optimistic.defaultTaskPermissionMode),
    defaultPartnerPermissionMode:
      patch.defaultPartnerPermissionMode ??
      (saved.defaultPartnerPermissionMode !== legacySavedMode
        ? saved.defaultPartnerPermissionMode
        : optimistic.defaultPartnerPermissionMode),
  };
}

async function executeSaveSettings(
  rt: StoreRuntime,
  patch: UpdateWorkbenchSettingsInput,
): Promise<WorkbenchSettings> {
  if (isValidUiLocale(patch.locale)) {
    setUiLocale(patch.locale);
  }
  const optimistic = mergeWorkbenchSettings(rt.getState().settings, patch);
  writeStoredSettings(optimistic);
  rt.setState((prev) => ({ ...prev, settings: optimistic, settingsSaving: true }));
  const client = rt.getClient();
  try {
    if (!client.updateSettings) {
      rt.setState((prev) => ({ ...prev, settingsSaving: false }));
      return optimistic;
    }
    const saved = reconcileSavedSettings(optimistic, await client.updateSettings(patch), patch);
    writeStoredSettings(saved);
    rt.setState((prev) => ({ ...prev, settings: saved, settingsSaving: false }));
    return saved;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, settingsSaving: false }));
    if (err instanceof DaemonApiError && err.status === 404) return optimistic;
    throw err;
  }
}

function buildSettingsNavAndSaveActions(
  rt: StoreRuntime,
): Pick<Phase5StoreActions, 'openSettings' | 'closeSettings' | 'setActiveSettingsTab' | 'hydrateSettings' | 'saveSettings'> {
  return {
    openSettings(tab) {
      rt.setState((prev) => ({ ...prev, activeNav: 'settings', ...(tab ? { activeSettingsTab: tab } : {}) }));
    },
    closeSettings() {
      rt.setState((prev) => (prev.activeNav === 'chat' ? prev : { ...prev, activeNav: 'chat' }));
    },
    setActiveSettingsTab(tab) {
      rt.setState((prev) => (prev.activeSettingsTab === tab ? prev : { ...prev, activeSettingsTab: tab }));
    },
    async hydrateSettings() {
      const client = rt.getClient();
      if (!client.getSettings) return rt.getState().settings;
      try {
        const remote = await client.getSettings();
        writeStoredSettings(remote);
        syncRemoteUiLocale(remote.locale);
        rt.setState((prev) => ({ ...prev, settings: remote }));
        return remote;
      } catch {
        return rt.getState().settings;
      }
    },
    saveSettings: (patch) => executeSaveSettings(rt, patch),
  };
}

async function syncPartnersAfterMutation(rt: StoreRuntime, detail: PartnerDetailRecord): Promise<void> {
  let refreshed: RegisteredPartnerRecord[] | null = null;
  try {
    refreshed = await rt.getClient().listPartners();
  } catch {
    refreshed = null;
  }
  rt.setState((prev) => {
    const existing = prev.partners.find((p) => p.partnerId === detail.id);
    const fallbackPartner = detailToRegisteredPartner(detail, existing);
    const nextPartners =
      refreshed && refreshed.length > 0
        ? refreshed
        : existing
          ? prev.partners.map((p) => (p.partnerId === detail.id ? fallbackPartner : p))
          : [...prev.partners, fallbackPartner];
    return {
      ...prev,
      partners: nextPartners,
      partnerDetailsById: { ...prev.partnerDetailsById, [detail.id]: detail },
      partnerSoulCache: { ...prev.partnerSoulCache, [detail.id]: detail.soulMarkdown },
    };
  });
}

async function executeRemovePartner(rt: StoreRuntime, partnerId: string): Promise<void> {
  const client = rt.getClient();
  if (!client.deletePartner) throw new Error('Daemon client does not implement deletePartner.');
  await client.deletePartner(partnerId);
  rt.setState((prev) => {
    const nextDetails = { ...prev.partnerDetailsById };
    const nextSouls = { ...prev.partnerSoulCache };
    delete nextDetails[partnerId];
    delete nextSouls[partnerId];
    return {
      ...prev,
      partners: prev.partners.filter((p) => p.partnerId !== partnerId),
      partnerDetailsById: nextDetails,
      partnerSoulCache: nextSouls,
    };
  });
}

function buildPartnerCrudActions(
  rt: StoreRuntime,
): Pick<Phase5StoreActions, 'fetchPartnerDetail' | 'savePartner' | 'removePartner'> {
  return {
    async fetchPartnerDetail(partnerId) {
      const client = rt.getClient();
      if (client.getPartnerDetail) {
        try {
          const detail = await client.getPartnerDetail(partnerId);
          rt.setState((prev) => ({
            ...prev,
            partnerDetailsById: { ...prev.partnerDetailsById, [detail.id]: detail },
            partnerSoulCache: { ...prev.partnerSoulCache, [detail.id]: detail.soulMarkdown },
          }));
          return detail;
        } catch (err) {
          if (!(err instanceof DaemonApiError) || err.status !== 404) throw err;
        }
      }
      const state = rt.getState();
      const found =
        state.partners.find((p) => p.partnerId === partnerId) ??
        (isDefaultPartnerAlias(partnerId)
          ? state.partners.find((p) => isDefaultPartnerAlias(p.partnerId))
          : undefined);
      const soul = state.partnerSoulCache[partnerId] ?? (found ? state.partnerSoulCache[found.partnerId] : undefined);
      return found ? synthesizeFallbackPartnerDetail(found, soul) : null;
    },
    async savePartner(mode, input, targetPartnerId) {
      const client = rt.getClient();
      const detail =
        mode === 'create'
          ? await (client.createPartner ? client.createPartner(input) : Promise.reject(new Error('Daemon client does not implement createPartner.')))
          : await (client.updatePartner ? client.updatePartner(targetPartnerId ?? input.id ?? '', input) : Promise.reject(new Error('Daemon client does not implement updatePartner.')));
      await syncPartnersAfterMutation(rt, detail);
      return detail;
    },
    removePartner: (partnerId) => executeRemovePartner(rt, partnerId),
  };
}

export function buildPhase5Actions(rt: StoreRuntime): Phase5StoreActions {
  return {
    ...buildSettingsNavAndSaveActions(rt),
    ...buildPartnerCrudActions(rt),
  };
}
