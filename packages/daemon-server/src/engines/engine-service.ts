/**
 * Purpose: Unified Phase 6A engine service coordinating binary resolution, quota probes, token imports, and model catalog.
 * Context: Powers /api/engines/*, /api/models/catalog, and PartnerSessionPool binaryPathOverride/extraEnv injection.
 * Exports/Usage: Export EngineService and EngineServiceOptions from './engine-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and sibling ./engines/* modules.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  ClaudeFetchModelsRequest, ClaudeFetchModelsResponse, ClaudeProviderMutationResult,
  ClaudeProvidersResponse, ClaudeProviderUpsertRequest, EngineRuntimeStatus, EnginesStatusSnapshot,
  ImportAntigravityTokenInput, ImportAntigravityTokenResult, ImportClaudeConfigInput, ImportClaudeConfigResult,
  ImportLocalAntigravityTokenInput, ImportLocalAntigravityTokenResult,
  LocalClaudeProviderSummary, ModelsCatalogResponse, ParsedClaudeEnvConfig,
  UpdateAgyModelsInput, UpdateAgyModelsResult, UpdateEnginePathsInput,
} from '../contracts.ts';
import { probeAgyUsage, readAgyLocalIdentity, type AgyIdentityPaths, type AgyUsageProbeResult } from './agy-account-usage.ts';
import {
  buildIsolatedAgyExtraEnv, clearIsolatedAgyAuthFiles, composeIsolatedAgyStatus, ensureIsolatedAgyDirs,
  readHostAgyCredentialForImport, resolveIsolatedAgyAuthPaths, writeIsolatedGoogleAccountEmail,
  type IsolatedAgyAuthPaths,
} from './agy-isolated-auth.ts';
import { importAntigravityTokenWithRollback, maskSecretToken, type VerifyAntigravityTokenFn } from './agy-token-import.ts';
import { isBinaryInPath, probeEngineVersion, resolveEngineBinary, type BinaryResolverOptions, type ResolvedBinaryInfo } from './binary-resolver.ts';
import { buildProviderAwareClaudeModels, discoverClaudeCatalogEntries, fetchClaudeModelsFromEndpoint } from './claude-model-catalog.ts';
import { ClaudeConfigImportError, parseClaudeEnvOrJsonSnippet, resolveLocalClaudeProviderById, scanLocalClaudeProviders, type ClaudeProviderProbePaths } from './claude-provider-import.ts';
import {
  buildClaudeProviderFromUpsert, buildClaudeRuntimeStatus, readPersistedEnginesCache,
  redactClaudeProviderProfile, resolveClaudeExtraEnv, toClaudeOverrideFromParsed,
  writePersistedEnginesCache, type LastKnownAgyQuota,
} from './claude-relay-usage.ts';
import { EngineConfigStore, type PersistedEngineConfig } from './engine-store.ts';
import { applyAgyDisabledModelIds, buildModelsCatalog, buildSyncFallbackCatalog, type ProbeAgyModelsFn, type ProbeClaudeModelsFn } from './model-catalog.ts';

const CATALOG_SCHEMA_VERSION = 2;

export type { LastKnownAgyQuota };

export interface EngineServiceOptions {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly hostHomeDir?: string;
  readonly brokerEnv?: Readonly<Record<string, string>>;
  readonly binaryOptions?: BinaryResolverOptions;
  readonly agyIdentityPaths?: AgyIdentityPaths;
  readonly claudeProbePaths?: ClaudeProviderProbePaths;
  readonly verifyAntigravityTokenFn?: VerifyAntigravityTokenFn;
  readonly probeAgyModelsFn?: ProbeAgyModelsFn;
  readonly probeClaudeModelsFn?: ProbeClaudeModelsFn;
  readonly probeAgyUsageFn?: (binaryPath: string | null, extraEnv?: Record<string, string>) => Promise<AgyUsageProbeResult>;
  readonly probeVersionFn?: (binaryPath: string | null) => Promise<string | null>;
  readonly fetchFn?: typeof fetch;
}

export class EngineService {
  readonly #store: EngineConfigStore;
  readonly #workspaceRoot: string;
  readonly #options: EngineServiceOptions;
  readonly #agyIsolatedPaths: IsolatedAgyAuthPaths;
  readonly #cacheFilePath: string;
  #statusCache?: EnginesStatusSnapshot;
  #catalogCache?: ModelsCatalogResponse;
  #cachedAgyProbe?: { binaryPath: string | null; models: readonly import('../contracts.ts').CatalogModelEntry[]; agyModes: readonly string[]; subscriptionTier: string | null };
  #lastKnownAgyQuota?: LastKnownAgyQuota;
  #statusInFlight?: Promise<EnginesStatusSnapshot>;
  #statusRefreshInFlight?: Promise<EnginesStatusSnapshot>;
  #catalogInFlight?: Promise<ModelsCatalogResponse>;
  #statusEpoch = 0;
  #catalogEpoch = 0;
  #cachedTier: string | null = null;

  constructor(options: EngineServiceOptions) {
    this.#options = options;
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#store = new EngineConfigStore(options.stateDir);
    this.#cacheFilePath = path.join(path.resolve(options.stateDir), 'engines-cache.json');
    this.#agyIsolatedPaths = resolveIsolatedAgyAuthPaths(options.stateDir, options.agyIdentityPaths);
  }

  get configStore(): EngineConfigStore {
    return this.#store;
  }

  getBinaryPathOverride(harness: HarnessId): string | undefined {
    const custom = this.#store.getBinaryPathOverride(harness);
    if (custom) return custom;
    const brokerEnv = this.#options.brokerEnv;
    if (harness === 'agy' && (brokerEnv?.MBOT_AGY_COMMAND || process.env.MBOT_AGY_COMMAND)) return undefined;
    if (harness === 'claude-code' && (brokerEnv?.MBOT_CLAUDE_COMMAND || process.env.MBOT_CLAUDE_COMMAND)) return undefined;
    const env = this.#options.binaryOptions?.env ?? process.env;
    if (isBinaryInPath(harness, env)) return undefined;
    const resolved = resolveEngineBinary(harness, null, this.#options.binaryOptions);
    return resolved.installed && resolved.binaryPath ? resolved.binaryPath : undefined;
  }

  getExtraEnv(harness: HarnessId): Record<string, string> | undefined {
    if (harness === 'agy') {
      ensureIsolatedAgyDirs(this.#agyIsolatedPaths);
      return buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths);
    }
    const explicit = this.#store.buildEngineExtraEnv(harness);
    return resolveClaudeExtraEnv({
      explicit,
      activeProvider: this.#store.getActiveClaudeProvider(),
      claudeSettingsPath: this.#options.claudeProbePaths?.claudeSettingsPath,
      homeDir: this.#options.binaryOptions?.homeDir,
    });
  }

  invalidateCaches(): void {
    this.#statusEpoch += 1;
    this.#catalogEpoch += 1;
    this.#statusCache = undefined;
    this.#catalogCache = undefined;
    this.#cachedAgyProbe = undefined;
    this.#statusInFlight = undefined;
    this.#statusRefreshInFlight = undefined;
    this.#catalogInFlight = undefined;
    if (this.#lastKnownAgyQuota) { this.savePersistedCache(); return; }
    try { fs.rmSync(this.#cacheFilePath, { force: true }); } catch { /* Ignore cache removal errors. */ }
  }

  private loadPersistedCache(): void {
    if (this.#statusCache && this.#catalogCache && this.#lastKnownAgyQuota) return;
    const raw = readPersistedEnginesCache(this.#cacheFilePath);
    const cfg = this.#store.getConfig();
    const hasToken = cfg.agyUseImportedTokenFile && fs.existsSync(this.#agyIsolatedPaths.tokenFilePath);
    if (!this.#statusCache && raw.status?.agy && raw.status?.claude && (hasToken || !raw.status.agy.loggedIn)) {
      this.#statusCache = raw.status;
      if (this.#cachedTier === null && raw.status.agy.subscriptionTier) this.#cachedTier = raw.status.agy.subscriptionTier;
    }
    if (!this.#catalogCache && raw.catalogSchemaVersion === CATALOG_SCHEMA_VERSION && raw.catalog && Array.isArray(raw.catalog.models)) {
      this.#catalogCache = raw.catalog;
    }
    if (hasToken && !this.#lastKnownAgyQuota && raw.lastKnownAgyQuota && Array.isArray(raw.lastKnownAgyQuota.quotaGroups)) {
      this.#lastKnownAgyQuota = raw.lastKnownAgyQuota;
      if (this.#cachedTier === null && raw.lastKnownAgyQuota.subscriptionTier) this.#cachedTier = raw.lastKnownAgyQuota.subscriptionTier;
    }
  }

  private savePersistedCache(): void {
    writePersistedEnginesCache(this.#cacheFilePath, {
      catalogSchemaVersion: CATALOG_SCHEMA_VERSION,
      ...(this.#statusCache ? { status: this.#statusCache } : {}),
      ...(this.#catalogCache ? { catalog: this.#catalogCache } : {}),
      ...(this.#lastKnownAgyQuota ? { lastKnownAgyQuota: this.#lastKnownAgyQuota } : {}),
    });
  }

  private clearCatalogCache(): void {
    this.loadPersistedCache();
    this.#catalogEpoch += 1;
    this.#catalogCache = undefined;
    this.#catalogInFlight = undefined;
    this.savePersistedCache();
  }

  private async refreshClaudeStatusOnly(): Promise<EngineRuntimeStatus> {
    this.clearCatalogCache();
    this.#statusEpoch += 1;
    this.#statusInFlight = undefined;
    this.#statusRefreshInFlight = undefined;
    const claude = await this.buildClaudeStatus();
    const agy = this.#statusCache?.agy ?? (await this.buildAgyStatus({ probeUsage: false }));
    this.#statusCache = { agy, claude };
    this.savePersistedCache();
    return claude;
  }

  async getEnginesStatus(options?: { refresh?: boolean }): Promise<EnginesStatusSnapshot> {
    this.loadPersistedCache();
    const refresh = options?.refresh === true;
    if (!refresh) {
      if (this.#statusCache) return this.#statusCache;
      if (this.#statusInFlight) return this.#statusInFlight;
    } else if (this.#statusRefreshInFlight) {
      return this.#statusRefreshInFlight;
    } else {
      this.#statusEpoch += 1;
    }
    const epoch = this.#statusEpoch;
    const probePromise = (async () => {
      const [agy, claude] = await Promise.all([this.buildAgyStatus({ probeUsage: refresh }), this.buildClaudeStatus()]);
      const snapshot: EnginesStatusSnapshot = { agy, claude };
      if (this.#statusEpoch === epoch) {
        this.#statusCache = snapshot;
        this.savePersistedCache();
      }
      return snapshot;
    })().finally(() => {
      if (refresh && this.#statusRefreshInFlight === probePromise) this.#statusRefreshInFlight = undefined;
      if (!refresh && this.#statusInFlight === probePromise) this.#statusInFlight = undefined;
    });
    if (refresh) this.#statusRefreshInFlight = probePromise;
    else this.#statusInFlight = probePromise;
    return probePromise;
  }

  async updateEnginePaths(input: UpdateEnginePathsInput): Promise<EnginesStatusSnapshot> {
    this.loadPersistedCache();
    this.#store.updatePaths(input);
    this.invalidateCaches();
    return this.getEnginesStatus({ refresh: true });
  }

  private async executeAgyTokenImport(opts: { rawToken: string; emailHint?: string | null; skipLiveVerify?: boolean }) {
    this.loadPersistedCache();
    const cfg = this.#store.getConfig();
    const bin = resolveEngineBinary('agy', cfg.agyCustomPath, this.#options.binaryOptions);
    ensureIsolatedAgyDirs(this.#agyIsolatedPaths);
    const result = await importAntigravityTokenWithRollback({
      rawToken: opts.rawToken,
      tokenFilePath: this.#agyIsolatedPaths.tokenFilePath,
      binaryPath: bin.installed ? bin.binaryPath : null,
      cwd: this.#workspaceRoot,
      extraEnv: buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths),
      skipLiveVerify: opts.skipLiveVerify,
      verifyFn: this.#options.verifyAntigravityTokenFn,
    });
    const resolvedEmail = opts.emailHint ?? result.parsed.normalized.id_token_email ?? null;
    writeIsolatedGoogleAccountEmail(this.#agyIsolatedPaths.googleAccountsPath, resolvedEmail);
    if (result.subscriptionTier) this.#cachedTier = result.subscriptionTier;
    this.#store.setAgyUseImportedTokenFile(true);
    this.invalidateCaches();
    const statuses = await this.getEnginesStatus({ refresh: true });
    return { result, resolvedEmail, statuses };
  }

  async importAntigravityToken(input: ImportAntigravityTokenInput): Promise<ImportAntigravityTokenResult> {
    const { result, statuses } = await this.executeAgyTokenImport({
      rawToken: input.rawToken,
      skipLiveVerify: input.skipLiveVerify,
    });
    return {
      status: statuses.agy,
      wasAutoCompleted: result.parsed.wasAutoCompleted,
      previewToken: {
        auth_method: result.parsed.normalized.auth_method,
        token_type: result.parsed.normalized.token.token_type,
        expiry: result.parsed.normalized.token.expiry ?? '1970-01-01T00:00:00Z',
        maskedRefreshToken: maskSecretToken(result.parsed.normalized.token.refresh_token),
      },
    };
  }

  async importLocalAntigravityToken(input?: ImportLocalAntigravityTokenInput): Promise<ImportLocalAntigravityTokenResult> {
    const hostHomeDir = this.#options.hostHomeDir ?? this.#options.binaryOptions?.homeDir ?? os.homedir();
    const candidate = readHostAgyCredentialForImport(hostHomeDir);
    const { result, resolvedEmail, statuses } = await this.executeAgyTokenImport({
      rawToken: candidate.rawToken,
      emailHint: candidate.email,
      skipLiveVerify: input?.skipLiveVerify,
    });
    return {
      imported: true,
      source: candidate.source,
      maskedToken: maskSecretToken(result.parsed.normalized.token.refresh_token),
      email: statuses.agy.email ?? resolvedEmail,
      status: statuses.agy,
    };
  }

  async resetAntigravityAuth(): Promise<EnginesStatusSnapshot & { readonly status: EngineRuntimeStatus }> {
    clearIsolatedAgyAuthFiles(this.#agyIsolatedPaths);
    this.#store.setAgyUseImportedTokenFile(false);
    this.#cachedTier = null;
    this.#lastKnownAgyQuota = undefined;
    this.invalidateCaches();
    const snapshot = await this.getEnginesStatus({ refresh: true });
    return { ...snapshot, status: snapshot.agy };
  }

  async updateAgyModels(input: UpdateAgyModelsInput): Promise<UpdateAgyModelsResult> {
    this.loadPersistedCache();
    const updated = input.disabledModelIds !== undefined
      ? this.#store.setAgyDisabledModelIds(input.disabledModelIds)
      : this.#store.toggleAgyModel(input.modelId!, Boolean(input.enabled));
    const disabled = [...updated.agyDisabledModelIds];
    if (this.#statusCache) {
      this.#statusCache = { ...this.#statusCache, agy: { ...this.#statusCache.agy, disabledModelIds: disabled } };
    }
    if (this.#catalogCache) {
      this.#catalogCache = applyAgyDisabledModelIds({ ...this.#catalogCache, fromCache: true }, disabled);
      this.savePersistedCache();
      return { disabledModelIds: disabled, catalog: this.#catalogCache };
    }
    this.savePersistedCache();
    return { disabledModelIds: disabled, catalog: await this.getModelsCatalog() };
  }

  async listLocalClaudeProviders(): Promise<LocalClaudeProviderSummary[]> { return scanLocalClaudeProviders(this.#options.claudeProbePaths); }

  async listClaudeProviders(): Promise<ClaudeProvidersResponse> {
    const cfg = this.#store.getConfig();
    return { providers: cfg.claudeProviders.map((p) => redactClaudeProviderProfile(p, cfg.activeClaudeProviderId)), activeProviderId: cfg.activeClaudeProviderId };
  }

  async upsertClaudeProvider(input: ClaudeProviderUpsertRequest): Promise<ClaudeProviderMutationResult> {
    const cfg = this.#store.getConfig();
    const existing = input.id ? cfg.claudeProviders.find((p) => p.id === input.id) : undefined;
    const nextProfile = buildClaudeProviderFromUpsert(input, existing);
    const updated = this.#store.upsertClaudeProvider(nextProfile, { activate: input.activate });
    const sameConn = Boolean(
      existing && this.#statusCache?.claude && updated.activeClaudeProviderId === cfg.activeClaudeProviderId &&
      existing.baseUrl === nextProfile.baseUrl && existing.authToken === nextProfile.authToken &&
      existing.apiKey === nextProfile.apiKey && existing.providerKind === nextProfile.providerKind,
    );
    const status = sameConn ? (this.clearCatalogCache(), this.#statusCache!.claude) : await this.refreshClaudeStatusOnly();
    return {
      provider: redactClaudeProviderProfile(nextProfile, updated.activeClaudeProviderId),
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId, status,
    };
  }

  async activateClaudeProvider(providerId: string): Promise<ClaudeProviderMutationResult> {
    const target = this.#store.getConfig().claudeProviders.find((p) => p.id === providerId);
    if (!target) throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${providerId}`);
    const updated = this.#store.activateClaudeProvider(providerId);
    const status = await this.refreshClaudeStatusOnly();
    return {
      provider: redactClaudeProviderProfile(target, updated.activeClaudeProviderId),
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId, status,
    };
  }

  async deleteClaudeProvider(
    providerId: string,
  ): Promise<ClaudeProvidersResponse & { readonly deletedId: string; readonly status: EngineRuntimeStatus }> {
    if (!this.#store.getConfig().claudeProviders.some((p) => p.id === providerId)) {
      throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${providerId}`);
    }
    const updated = this.#store.deleteClaudeProvider(providerId);
    const status = await this.refreshClaudeStatusOnly();
    return {
      deletedId: providerId,
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId, status,
    };
  }

  async fetchClaudeProviderModels(input: ClaudeFetchModelsRequest): Promise<ClaudeFetchModelsResponse> {
    const cfg = this.#store.getConfig();
    const stored = input.providerId ? cfg.claudeProviders.find((p) => p.id === input.providerId) : undefined;
    const local = input.providerId && !stored
      ? resolveLocalClaudeProviderById(input.providerId, this.#options.claudeProbePaths)?.config
      : undefined;
    if (input.providerId && !stored && !local) {
      throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${input.providerId}`);
    }
    return fetchClaudeModelsFromEndpoint({
      baseUrl: input.baseUrl ?? stored?.baseUrl ?? local?.baseUrl,
      authToken: input.authToken ?? stored?.authToken ?? local?.authToken,
      apiKey: input.apiKey ?? stored?.apiKey ?? local?.apiKey,
      customHeaders: input.customHeaders ?? stored?.customHeaders ?? local?.customHeaders,
      providerKind: input.providerKind ?? stored?.providerKind ?? local?.providerKind,
      fetchFn: this.#options.fetchFn,
    });
  }

  async importClaudeConfig(input: ImportClaudeConfigInput): Promise<ImportClaudeConfigResult> {
    if (input.clear) {
      this.#store.setClaudeOverride(null);
      const status = await this.refreshClaudeStatusOnly();
      return { status, wasAutoCompleted: false, appliedSource: 'cleared', baseUrl: status.endpointUrl ?? null, maskedCredential: status.maskedApiKey ?? null };
    }
    const resolved = this.resolveClaudeImportInput(input);
    this.#store.setClaudeOverride(toClaudeOverrideFromParsed(resolved.parsed, resolved.appliedSource, { name: resolved.name, providerId: input.providerId }));
    const status = await this.refreshClaudeStatusOnly();
    return {
      status, wasAutoCompleted: resolved.parsed.wasAutoCompleted, appliedSource: resolved.appliedSource,
      baseUrl: resolved.parsed.baseUrl, maskedCredential: resolved.parsed.maskedCredential,
      ...(resolved.parsed.model ? { model: resolved.parsed.model } : {}),
    };
  }

  private async buildCatalogSnapshot(refresh?: boolean): Promise<{ response: ModelsCatalogResponse; subscriptionTier: string | null }> {
    const cfg = this.#store.getConfig();
    const activeProvider = this.#store.getActiveClaudeProvider();
    const claudeExtraEnv = this.getExtraEnv('claude-code');
    const agyBin = resolveEngineBinary('agy', cfg.agyCustomPath, this.#options.binaryOptions);
    const claudeBin = resolveEngineBinary('claude-code', cfg.claudeCustomPath, this.#options.binaryOptions);
    const discoveredClaude = await discoverClaudeCatalogEntries({
      activeProvider, claudeExtraEnv, binaryPath: claudeBin.binaryPath, installed: claudeBin.installed,
      cwd: this.#workspaceRoot, refresh, probeClaudeModelsFn: this.#options.probeClaudeModelsFn, fetchFn: this.#options.fetchFn,
    });
    const customModel = activeProvider?.modelSlots?.defaultModel ?? cfg.claudeOverride?.model;
    const claudeModels = buildProviderAwareClaudeModels({
      claudeInstalled: claudeBin.installed, customModel, discoveredModels: discoveredClaude, activeProvider, extraEnv: claudeExtraEnv,
      env: this.#options.binaryOptions?.env, claudeSettingsPath: this.#options.claudeProbePaths?.claudeSettingsPath, homeDir: this.#options.binaryOptions?.homeDir,
    });
    const reuseAgy = !refresh && this.#cachedAgyProbe && this.#cachedAgyProbe.binaryPath === agyBin.binaryPath ? this.#cachedAgyProbe : undefined;
    const built = await buildModelsCatalog({
      agyBinaryPath: agyBin.binaryPath, agyInstalled: agyBin.installed,
      agyExtraEnv: this.#store.buildEngineExtraEnv('agy') ?? buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths),
      agyDisabledModelIds: cfg.agyDisabledModelIds, claudeInstalled: claudeBin.installed, cwd: this.#workspaceRoot,
      probeAgyFn: reuseAgy ? async () => ({ models: reuseAgy.models, agyModes: reuseAgy.agyModes, subscriptionTier: reuseAgy.subscriptionTier }) : this.#options.probeAgyModelsFn,
      claudeModels,
    });
    if (!reuseAgy) {
      this.#cachedAgyProbe = {
        binaryPath: agyBin.binaryPath,
        models: built.response.models.filter((m) => m.engine === 'agy'),
        agyModes: built.response.agyModes,
        subscriptionTier: built.subscriptionTier,
      };
    }
    return built;
  }

  getCachedModelsCatalog(): ModelsCatalogResponse {
    this.loadPersistedCache();
    const cfg = this.#store.getConfig();
    if (this.#catalogCache) return applyAgyDisabledModelIds({ ...this.#catalogCache, fromCache: true }, cfg.agyDisabledModelIds);
    return buildSyncFallbackCatalog(this.#store.getActiveClaudeProvider(), cfg.claudeOverride?.model, cfg.agyDisabledModelIds);
  }

  async getModelsCatalog(options?: { refresh?: boolean }): Promise<ModelsCatalogResponse> {
    this.loadPersistedCache();
    const cfg = this.#store.getConfig();
    if (!options?.refresh && this.#catalogCache) return applyAgyDisabledModelIds({ ...this.#catalogCache, fromCache: true }, cfg.agyDisabledModelIds);
    if (this.#catalogInFlight) return this.#catalogInFlight;
    const epoch = this.#catalogEpoch;
    const probePromise = this.buildCatalogSnapshot(options?.refresh)
      .then((built) => {
        if (this.#catalogEpoch === epoch) {
          if (built.subscriptionTier) this.#cachedTier = built.subscriptionTier;
          this.#catalogCache = built.response;
          this.savePersistedCache();
        }
        return built.response;
      })
      .finally(() => {
        if (this.#catalogInFlight === probePromise) this.#catalogInFlight = undefined;
      });
    this.#catalogInFlight = probePromise;
    return probePromise;
  }

  private resolveClaudeImportInput(input: ImportClaudeConfigInput): { parsed: ParsedClaudeEnvConfig; appliedSource: 'snippet' | 'local-provider'; name?: string } {
    if (input.providerId) {
      const provider = resolveLocalClaudeProviderById(input.providerId, this.#options.claudeProbePaths);
      if (!provider) throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Local Claude provider not found: ${input.providerId}`);
      return { parsed: provider.config, appliedSource: 'local-provider', name: provider.summary.name };
    }
    if (input.rawSnippet !== undefined) return { parsed: parseClaudeEnvOrJsonSnippet(input.rawSnippet), appliedSource: 'snippet' };
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'Provide rawSnippet, providerId, or clear=true.');
  }

  private async probeVersion(binaryPath: string | null, installed: boolean): Promise<string | null> {
    if (!installed || !binaryPath) return null;
    if (this.#options.probeVersionFn) return this.#options.probeVersionFn(binaryPath);
    return probeEngineVersion(binaryPath, this.#options.binaryOptions?.env);
  }

  private async buildAgyStatus(options: { probeUsage: boolean }): Promise<EngineRuntimeStatus> {
    const cfg = this.#store.getConfig();
    const bin = resolveEngineBinary('agy', cfg.agyCustomPath, this.#options.binaryOptions);
    const binaryChanged = this.#lastKnownAgyQuota?.binaryPath !== undefined && this.#lastKnownAgyQuota.binaryPath !== bin.binaryPath;
    if (!bin.installed || !bin.binaryPath || binaryChanged) this.#lastKnownAgyQuota = undefined;
    const version = await this.probeVersion(bin.binaryPath, bin.installed);
    const hasToken = cfg.agyUseImportedTokenFile && fs.existsSync(this.#agyIsolatedPaths.tokenFilePath);
    const base = { bin, version, disabledModelIds: cfg.agyDisabledModelIds, fallbackQuota: this.#lastKnownAgyQuota };
    if (!bin.installed) {
      const error = bin.isCustomPath ? `Custom path not executable: ${bin.customPath}` : undefined;
      return composeIsolatedAgyStatus({ ...base, identity: { email: null, subscriptionTier: null }, loggedIn: false, quotaGroups: [], error });
    }
    if (!hasToken) {
      if (!cfg.agyUseImportedTokenFile) this.#lastKnownAgyQuota = undefined;
      return composeIsolatedAgyStatus({ ...base, identity: { email: null, subscriptionTier: null }, loggedIn: false, quotaGroups: [] });
    }
    const identity = readAgyLocalIdentity({ useImportedTokenFile: true, cachedTier: this.#cachedTier, paths: this.#agyIsolatedPaths });
    if (!options.probeUsage) {
      const cached = this.#lastKnownAgyQuota;
      return composeIsolatedAgyStatus({ ...base, identity, loggedIn: true, quotaGroups: cached?.quotaGroups ?? [], quotaUpdatedAt: cached?.updatedAt });
    }
    const extraEnv = buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths);
    const usageProbe = await (this.#options.probeAgyUsageFn ? this.#options.probeAgyUsageFn(bin.binaryPath, extraEnv) : probeAgyUsage(bin.binaryPath, extraEnv));
    return this.resolveAgyProbeOutcome(bin, version, identity, cfg, usageProbe);
  }

  private resolveAgyProbeOutcome(
    bin: ResolvedBinaryInfo, version: string | null, identity: { email: string | null; subscriptionTier: string | null },
    cfg: PersistedEngineConfig, usageProbe: AgyUsageProbeResult,
  ): EngineRuntimeStatus {
    const now = new Date().toISOString();
    const base = { bin, version, identity, disabledModelIds: cfg.agyDisabledModelIds };
    if (usageProbe.ok) {
      if (usageProbe.quotaGroups.length > 0) {
        this.#lastKnownAgyQuota = { quotaGroups: usageProbe.quotaGroups, email: identity.email, subscriptionTier: identity.subscriptionTier, binaryPath: bin.binaryPath, updatedAt: now };
      }
      return composeIsolatedAgyStatus({ ...base, fallbackQuota: this.#lastKnownAgyQuota, loggedIn: true, quotaGroups: usageProbe.quotaGroups, quotaStale: false, quotaUpdatedAt: now });
    }
    const fallback = this.#lastKnownAgyQuota;
    if (fallback && fallback.quotaGroups.length > 0) {
      const loggedIn = Boolean(bin.installed && (identity.email || fallback.email || fallback.quotaGroups.length > 0));
      return composeIsolatedAgyStatus({ ...base, fallbackQuota: fallback, loggedIn, quotaGroups: fallback.quotaGroups, quotaStale: true, quotaUpdatedAt: fallback.updatedAt, quotaError: usageProbe.error });
    }
    return composeIsolatedAgyStatus({ ...base, loggedIn: false, quotaGroups: [], error: usageProbe.error });
  }

  private async buildClaudeStatus(): Promise<EngineRuntimeStatus> {
    const cfg = this.#store.getConfig();
    const bin = resolveEngineBinary('claude-code', cfg.claudeCustomPath, this.#options.binaryOptions);
    const version = await this.probeVersion(bin.binaryPath, bin.installed);
    return buildClaudeRuntimeStatus({
      bin, version, activeProvider: this.#store.getActiveClaudeProvider(), override: cfg.claudeOverride,
      claudeProbePaths: this.#options.claudeProbePaths, homeDir: this.#options.binaryOptions?.homeDir,
      env: this.#options.binaryOptions?.env, fetchFn: this.#options.fetchFn,
    });
  }
}
