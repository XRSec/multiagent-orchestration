/**
 * Purpose: Partner manifest loader, compiler cache, and SQLite partner registry synchronizer.
 * Context: Scans workspace partnersRootDir and <stateDir>/partners while preserving global-agent and built-in partners.
 * Exports/Usage: Export PartnerRegistryManager from './partner-registry.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ../db/*.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createDefaultBuiltInArtifact,
  createPartnerCompiler,
  isMbotControlAuthorized,
  loadPartnerSourceBundle,
  pruneStaleRuntimeAgyAgents,
} from '@multiagent/agent-bridge';
import {
  HarnessIdSchema,
  type CompiledPartnerArtifact,
  type HarnessId,
  type McpServerSpec,
  type PartnerRuntimeSnapshot,
  type PartnerSourceBundle,
  type PassiveModelsConfig,
} from '@multiagent/agent-bridge/contracts';
import type { RegisteredPartnerRecord } from '../contracts.ts';
import {
  CapabilityRegistryService,
  discoverMergedSkills,
  migrateLegacyPartnerPrivateSkillsToBotPool,
  resolveEnabledPartnerSkillIds,
  seedBundledBotSkills,
  syncPartnerBotSkillSymlinks,
} from '../capabilities/index.ts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolvePartnerEffectiveAvatar } from '../media/avatar-value.ts';
import type { MediaService } from '../media/media-service.ts';
import { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { BundledPartnerSeeder } from './bundled-partner-seeder.ts';
import { normalizeLegacyUnmodifiedPartnerManifest, resolvePartnerSearchRoots } from './managed-harness-partner-resolver.ts';

export function canonicalizePartnerId(partnerId: string): string {
  return partnerId === 'default-agy' || partnerId === 'default-claude' ? 'default' : partnerId;
}

export interface PartnerRegistryManagerOptions {
  store: DaemonSqliteStore;
  importStore: DaemonImportStore;
  partnersRootDir: string;
  stateDir: string;
  workspaceRoot: string;
  bundledPartnersDir?: string;
  seedOptionalBundled?: boolean;
  compiledRootDir?: string;
  sharedSkillsRootDir?: string;
  sharedMcpPool?: Record<string, McpServerSpec>;
  capabilityRegistry?: CapabilityRegistryService;
  settingsStore?: WorkbenchSettingsStore;
  registerAgentsJson?: 'workspace' | 'custom' | 'none';
  customAgentsJsonPath?: string;
  mediaService?: MediaService;
}

async function hasManifestFile(partnerDir: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(partnerDir, 'manifest.json'))).isFile();
  } catch {
    return false;
  }
}

async function listPartnerDirs(rootDir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const partnerDir = path.join(rootDir, entry.name);
    if (await hasManifestFile(partnerDir)) dirs.push(partnerDir);
  }
  return dirs;
}

function registeredModelDefaults(m: PartnerSourceBundle['manifest']) {
  return {
    ...(m.passiveModels ? { passiveModels: { ...m.passiveModels } } : {}),
    ...(m.defaultModel ? { defaultModel: m.defaultModel } : {}),
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.ultracode !== undefined ? { ultracode: m.ultracode } : {}),
    ...(m.fastMode !== undefined ? { fastMode: m.fastMode } : {}),
    ...(m.fallbackModels ? { fallbackModels: [...m.fallbackModels] } : {}),
    ...(m.defaultPermissionMode ? { defaultPermissionMode: m.defaultPermissionMode } : {}),
  };
}

function toRegisteredPartnerRecord(
  bundle: PartnerSourceBundle,
  defaultHarness: HarnessId,
  snapshot: PartnerRuntimeSnapshot,
): RegisteredPartnerRecord {
  const m = bundle.manifest;
  const avatar = resolvePartnerEffectiveAvatar(m.id, m.avatar);
  return {
    partnerId: m.id,
    name: m.name,
    description: m.description,
    defaultHarness,
    modelTier: m.modelTier,
    avatar,
    avatarColor: m.avatarColor ?? null,
    ...registeredModelDefaults(m),
    ...(m.mainAgent !== undefined ? { mainAgent: m.mainAgent } : {}),
    ...(m.subagent !== undefined ? { subagent: m.subagent } : {}),
    ...(m.guideOnly !== undefined ? { guideOnly: m.guideOnly } : {}),
    ...(m.internalOnly !== undefined ? { internalOnly: m.internalOnly } : {}),
    allowedTools: [...snapshot.allowedNativeTools],
    skills: [...m.skills],
    ...(m.skillGrants ? { skillGrants: { ...m.skillGrants } } : {}),
    ...(m.delegatesTo ? { delegatesTo: [...m.delegatesTo] } : {}),
    mcpServers: [...m.mcpServers],
    mbotControlEnabled: isMbotControlAuthorized({
      partnerId: m.id,
      mbotControlEnabled: m.mbotControlEnabled,
    }),
    runtimeEpochSha256: snapshot.runtimeEpochSha256,
    updatedAt: new Date().toISOString(),
  };
}

function syncPassiveModelsConfigBlob(
  store: DaemonSqliteStore,
  partnerId: string,
  passiveModels?: PassiveModelsConfig | null,
  guideOnly?: boolean,
): void {
  const row = store.db.prepare('SELECT config_json FROM partners WHERE partner_id = ?').get(partnerId) as
    | { config_json: string | null }
    | undefined;
  if (!row) return;
  const parsed = row.config_json ? (JSON.parse(row.config_json) as Record<string, unknown>) : {};
  if (passiveModels && (passiveModels.agy !== undefined || passiveModels['claude-code'] !== undefined)) {
    parsed.passiveModels = passiveModels;
  } else {
    delete parsed.passiveModels;
  }
  if (guideOnly !== undefined) parsed.guideOnly = guideOnly;
  else delete parsed.guideOnly;
  store.db.prepare('UPDATE partners SET config_json = ? WHERE partner_id = ?').run(JSON.stringify(parsed), partnerId);
}

export class PartnerRegistryManager {
  readonly #store: DaemonSqliteStore;
  readonly #importStore: DaemonImportStore;
  readonly #partnersRootDir: string;
  readonly #stateDir: string;
  readonly #workspaceRoot: string;
  readonly #compiledRootDir?: string;
  readonly #sharedSkillsRootDir?: string;
  readonly #sharedMcpPool?: Record<string, McpServerSpec>;
  readonly #capabilityRegistry: CapabilityRegistryService;
  readonly #settingsStore: WorkbenchSettingsStore;
  readonly #registerAgentsJson: 'workspace' | 'custom' | 'none';
  readonly #customAgentsJsonPath?: string;
  readonly #seeder: BundledPartnerSeeder;
  readonly #bundles = new Map<string, PartnerSourceBundle>();
  readonly #compiledCache = new Map<string, CompiledPartnerArtifact>();
  #mediaService?: MediaService;
  #seedOptionalBundled = true;

  constructor(options: PartnerRegistryManagerOptions) {
    this.#store = options.store;
    this.#importStore = options.importStore;
    this.#partnersRootDir = path.resolve(options.partnersRootDir);
    this.#stateDir = path.resolve(options.stateDir);
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#compiledRootDir = options.compiledRootDir ? path.resolve(options.compiledRootDir) : undefined;
    this.#capabilityRegistry = options.capabilityRegistry ?? new CapabilityRegistryService(this.#stateDir);
    this.#settingsStore =
      options.settingsStore ?? new WorkbenchSettingsStore({ stateDir: this.#stateDir, workspaceRoot: this.#workspaceRoot });
    this.#sharedSkillsRootDir = options.sharedSkillsRootDir
      ? path.resolve(options.sharedSkillsRootDir)
      : this.#capabilityRegistry.skillsDir;
    this.#sharedMcpPool = options.sharedMcpPool;
    this.#registerAgentsJson = options.registerAgentsJson ?? 'workspace';
    this.#customAgentsJsonPath = options.customAgentsJsonPath ? path.resolve(options.customAgentsJsonPath) : undefined;
    this.#seeder = new BundledPartnerSeeder({
      partnersRootDir: this.#partnersRootDir,
      stateDir: this.#stateDir,
      bundledPartnersDir: options.bundledPartnersDir,
    });
    this.#seedOptionalBundled = options.seedOptionalBundled ?? true;
    this.#mediaService = options.mediaService;
  }

  setMediaService(mediaService: MediaService): void {
    this.#mediaService = mediaService;
  }

  get partnersRootDir(): string { return this.#partnersRootDir; }
  get stateDir(): string { return this.#stateDir; }
  get statePartnersDir(): string { return path.join(this.#stateDir, 'partners'); }
  get runtimeAgyDir(): string { return path.join(this.#stateDir, 'runtime', 'agy'); }
  get runtimeClaudeDir(): string { return path.join(this.#stateDir, 'runtime', 'claude'); }
  get workspaceRoot(): string { return this.#workspaceRoot; }
  get compiledRootDir(): string | undefined { return this.#compiledRootDir; }
  get sharedSkillsRootDir(): string | undefined { return this.#sharedSkillsRootDir; }
  get registerAgentsJson(): 'workspace' | 'custom' | 'none' { return this.#registerAgentsJson; }
  get bundledSeeder(): BundledPartnerSeeder { return this.#seeder; }

  setBundledPartnersDir(dir: string): void {
    this.#seeder.setBundledPartnersDir(dir);
  }

  configureBundledSeeding(options: { bundledPartnersDir?: string; seedOptionalBundled?: boolean }): void {
    if (options.bundledPartnersDir) this.#seeder.setBundledPartnersDir(options.bundledPartnersDir);
    if (options.seedOptionalBundled !== undefined) this.#seedOptionalBundled = options.seedOptionalBundled;
  }
  getPartnerManifest(partnerId: string): PartnerSourceBundle['manifest'] | undefined {
    return this.#bundles.get(canonicalizePartnerId(partnerId))?.manifest;
  }

  resolvePartnerDir(partnerId: string): string | undefined {
    const id = canonicalizePartnerId(partnerId);
    const cached = this.#bundles.get(id)?.partnerDir;
    if (cached) return cached;
    for (const { rootDir } of this.#canonicalRootEntries()) {
      const candidate = path.join(rootDir, id);
      if (fsSync.existsSync(path.join(candidate, 'manifest.json'))) return candidate;
    }
    return undefined;
  }

  #canonicalRootEntries() {
    return resolvePartnerSearchRoots({
      workspaceRoot: this.#workspaceRoot,
      partnersRootDir: this.#partnersRootDir,
      stateDir: this.#stateDir,
      includeBundled: false,
    });
  }

  #normalizeBundleIfStateLegacy(bundle: PartnerSourceBundle, rootDir: string): PartnerSourceBundle {
    if (path.resolve(rootDir) !== path.resolve(this.statePartnersDir)) return bundle;
    const normalized = normalizeLegacyUnmodifiedPartnerManifest(bundle.manifest as unknown as Record<string, unknown>);
    if (normalized === (bundle.manifest as unknown)) return bundle;
    return { ...bundle, manifest: normalized as unknown as PartnerSourceBundle['manifest'] };
  }

  isPartnerControlEnabled(partnerId: string): boolean | undefined {
    const id = canonicalizePartnerId(partnerId);
    const manifest = this.getPartnerManifest(id);
    if (manifest && typeof manifest.mbotControlEnabled === 'boolean') {
      return manifest.mbotControlEnabled;
    }
    return this.#store.getPartner(id)?.mbotControlEnabled;
  }

  #withControlEnabled(record: RegisteredPartnerRecord): RegisteredPartnerRecord {
    const manifestEnabled = this.getPartnerManifest(record.partnerId)?.mbotControlEnabled;
    return {
      ...record,
      mbotControlEnabled: isMbotControlAuthorized({
        partnerId: record.partnerId,
        mbotControlEnabled: manifestEnabled ?? record.mbotControlEnabled,
      }),
    };
  }

  invalidateAllCompiled(): void {
    this.#compiledCache.clear();
  }

  invalidatePartner(partnerId: string): void {
    const id = canonicalizePartnerId(partnerId);
    this.#bundles.delete(id);
    this.#compiledCache.clear();
  }

  async ensureDefaultPartnerSeeded(): Promise<void> {
    await this.#seeder.ensureDefaultPartnerSeeded();
  }

  async syncPartner(partnerId: string, preferredHarness?: HarnessId): Promise<RegisteredPartnerRecord> {
    const id = canonicalizePartnerId(partnerId);
    this.invalidatePartner(id);
    if (id === 'default') await this.ensureDefaultPartnerSeeded();
    const existing = this.#store.getPartner(id);
    const bundle = await this.loadBundle(id);
    const targetHarness = preferredHarness ?? existing?.defaultHarness ?? bundle.manifest.defaultHarness ?? 'agy';
    const artifact = await this.compilePartner(id, targetHarness);
    const record = toRegisteredPartnerRecord(bundle, targetHarness, artifact.snapshot);
    const saved = this.#store.upsertPartner(record);
    syncPassiveModelsConfigBlob(this.#store, id, record.passiveModels, record.guideOnly);
    this.#mediaService?.syncPartnerAvatarRef(id, record.avatar);
    return {
      ...saved,
      ...(record.passiveModels ? { passiveModels: record.passiveModels } : {}),
      mbotControlEnabled: record.mbotControlEnabled,
    };
  }

  async #registerCurator(activeIds: string[]): Promise<void> {
    const dir = path.resolve(import.meta.dirname, '../../bundled-partners/memory-curator');
    const bundle = await loadPartnerSourceBundle(dir);
    this.#bundles.set(bundle.manifest.id, bundle);
    const artifact = await this.compilePartner(bundle.manifest.id, 'agy');
    this.#store.upsertPartner(toRegisteredPartnerRecord(bundle, 'agy', artifact.snapshot));
    activeIds.push(bundle.manifest.id);
  }

  async reloadPartners(): Promise<RegisteredPartnerRecord[]> {
    this.#compiledCache.clear();
    this.#bundles.clear();
    if (this.#seedOptionalBundled) {
      await this.#seeder.seedMissingBundledPartners();
      seedBundledBotSkills(this.#stateDir, this.#seeder.bundledBotSkillsDir);
    } else {
      await this.#seeder.ensureDefaultPartnerSeeded();
    }
    migrateLegacyPartnerPrivateSkillsToBotPool(this.#stateDir);
    const activeIds: string[] = [];
    await this.#registerCurator(activeIds);
    const globalImportIds = new Set(
      this.#importStore.listSessionImports().filter((r) => r.hasGlobalAgentFile).map((r) => r.partnerId),
    );
    for (const { rootDir } of this.#canonicalRootEntries()) {
      await this.scanPartnerRoot(rootDir, activeIds, globalImportIds);
    }
    for (const existing of this.#store.listPartners()) {
      if (existing.partnerId === 'default-agy' || existing.partnerId === 'default-claude') continue;
      if ((existing.partnerId === 'default' || globalImportIds.has(existing.partnerId)) && !activeIds.includes(existing.partnerId)) {
        activeIds.push(existing.partnerId);
      }
    }
    this.#store.deleteMissingPartners(activeIds);
    this.#mediaService?.pruneMissingPartnerRefs(activeIds);
    await pruneStaleRuntimeAgyAgents(this.runtimeAgyDir, activeIds);
    return this.#store.listPartners().map((p) => this.#withControlEnabled(p));
  }

  async setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord> {
    const id = canonicalizePartnerId(partnerId);
    const targetHarness = HarnessIdSchema.parse(harness);
    const existing = this.#store.getPartner(id);
    if (!existing) throw new Error(`Partner not found: ${partnerId}`);
    const artifact = await this.compilePartner(id, targetHarness);
    const saved = this.#store.upsertPartner({
      ...existing,
      defaultHarness: targetHarness,
      allowedTools: [...artifact.snapshot.allowedNativeTools],
      runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256,
      updatedAt: new Date().toISOString(),
    });
    const passiveModels = this.getPartnerManifest(id)?.passiveModels ?? existing.passiveModels;
    const guideOnly = this.getPartnerManifest(id)?.guideOnly ?? existing.guideOnly;
    syncPassiveModelsConfigBlob(this.#store, id, passiveModels, guideOnly);
    return this.#withControlEnabled({ ...saved, ...(passiveModels ? { passiveModels } : {}) });
  }

  async compilePartner(
    partnerId: string,
    harness: HarnessId,
    targetWorkspaceRoot?: string,
  ): Promise<CompiledPartnerArtifact> {
    const id = canonicalizePartnerId(partnerId);
    const effectiveWorkspaceRoot = path.resolve(targetWorkspaceRoot ?? this.#workspaceRoot);
    const defaultPassiveModels = this.#settingsStore.getSettings().defaultPassiveModels;
    const cacheKey = `${id}::${harness}::${effectiveWorkspaceRoot}::${JSON.stringify(defaultPassiveModels ?? null)}`;
    const cached = this.#compiledCache.get(cacheKey);
    if (cached) return cached;
    if (id === 'default') await this.ensureDefaultPartnerSeeded();
    let bundle: PartnerSourceBundle;
    try {
      bundle = await this.loadBundle(id);
    } catch (error) {
      if (id === 'default') {
        const fallback = createDefaultBuiltInArtifact({ partnerId: 'default', harness, useDefaultAgent: true });
        this.#compiledCache.set(cacheKey, fallback);
        return fallback;
      }
      throw error;
    }
    const peerPartnerBundles = bundle.manifest.internalOnly ? [] : await this.loadAllPeerBundles();
    const effectiveMcpPool = { ...this.#capabilityRegistry.getSharedMcpPool(), ...this.#sharedMcpPool };
    const externalSkills = bundle.manifest.internalOnly ? [] : discoverMergedSkills({
      cwd: effectiveWorkspaceRoot, stateDir: this.#stateDir, partnerDir: bundle.partnerDir,
    });
    const artifact = await createPartnerCompiler(harness).compile({
      partnerDir: bundle.partnerDir, workspaceRoot: effectiveWorkspaceRoot, compiledRootDir: this.#compiledRootDir,
      runtimeAgyDir: this.runtimeAgyDir, runtimeClaudeDir: this.runtimeClaudeDir, peerPartnerBundles,
      sharedSkillsRootDir: this.#sharedSkillsRootDir, sharedMcpPool: effectiveMcpPool, externalSkills,
      defaultPassiveModels, registerAgentsJson: this.#registerAgentsJson, customAgentsJsonPath: this.#customAgentsJsonPath,
    });
    this.#compiledCache.set(cacheKey, artifact);
    return artifact;
  }

  async #syncStateSkills(bundle: PartnerSourceBundle, rootDir: string) {
    if (path.resolve(rootDir) !== path.resolve(this.statePartnersDir)) return bundle;
    const { partnerDir, manifest } = bundle;
    const links = syncPartnerBotSkillSymlinks(this.#stateDir, partnerDir, resolveEnabledPartnerSkillIds(manifest));
    if (!links.linked.length && !links.unlinked.length) return bundle;
    return this.#normalizeBundleIfStateLegacy(await loadPartnerSourceBundle(partnerDir), rootDir);
  }

  #preferredHarness(manifest: PartnerSourceBundle['manifest']) {
    return this.#store.getPartner(manifest.id)?.defaultHarness ?? manifest.defaultHarness ?? 'agy';
  }

  private async scanPartnerRoot(rootDir: string, activeIds: string[], globalImportIds: Set<string>): Promise<void> {
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const partnerDir = path.join(rootDir, entry.name);
      if (!(await hasManifestFile(partnerDir))) continue;
      let bundle = this.#normalizeBundleIfStateLegacy(await loadPartnerSourceBundle(partnerDir), rootDir);
      if (activeIds.includes(bundle.manifest.id)) continue;
      bundle = await this.#syncStateSkills(bundle, rootDir);
      this.#bundles.set(bundle.manifest.id, bundle);
      activeIds.push(bundle.manifest.id);
      if (globalImportIds.has(bundle.manifest.id) && this.#store.getPartner(bundle.manifest.id)) continue;
      const defaultHarness = this.#preferredHarness(bundle.manifest);
      const artifact = await this.compilePartner(bundle.manifest.id, defaultHarness);
      const record = toRegisteredPartnerRecord(bundle, defaultHarness, artifact.snapshot);
      this.#store.upsertPartner(record);
      syncPassiveModelsConfigBlob(this.#store, bundle.manifest.id, record.passiveModels, record.guideOnly);
      this.#mediaService?.syncPartnerAvatarRef(bundle.manifest.id, record.avatar);
    }
  }

  private async loadAllPeerBundles(): Promise<PartnerSourceBundle[]> {
    const byDir = new Map<string, PartnerSourceBundle>();
    for (const bundle of this.#bundles.values()) {
      byDir.set(bundle.partnerDir, bundle);
    }
    const collected = new Map<string, PartnerSourceBundle>();
    for (const { rootDir } of this.#canonicalRootEntries()) {
      const dirs = await listPartnerDirs(rootDir);
      for (const partnerDir of dirs) {
        const bundle = byDir.get(partnerDir)
          ?? this.#normalizeBundleIfStateLegacy(await loadPartnerSourceBundle(partnerDir), rootDir);
        if (bundle.manifest.internalOnly || bundle.manifest.id === 'memory-curator') continue;
        if (!this.#bundles.has(bundle.manifest.id)) this.#bundles.set(bundle.manifest.id, bundle);
        if (!collected.has(bundle.manifest.id)) collected.set(bundle.manifest.id, bundle);
      }
    }
    return [...collected.values()];
  }

  private async loadBundle(partnerId: string): Promise<PartnerSourceBundle> {
    if (partnerId === 'memory-curator') return loadPartnerSourceBundle(path.resolve(import.meta.dirname, '../../bundled-partners/memory-curator'));
    const cached = this.#bundles.get(partnerId);
    if (cached) return cached;
    for (const { rootDir } of this.#canonicalRootEntries()) {
      const candidate = path.join(rootDir, partnerId);
      if (await hasManifestFile(candidate)) {
        const bundle = this.#normalizeBundleIfStateLegacy(await loadPartnerSourceBundle(candidate), rootDir);
        this.#bundles.set(partnerId, bundle);
        return bundle;
      }
    }
    const bundle = await loadPartnerSourceBundle(path.join(this.#partnersRootDir, partnerId));
    this.#bundles.set(partnerId, bundle);
    return bundle;
  }
}
