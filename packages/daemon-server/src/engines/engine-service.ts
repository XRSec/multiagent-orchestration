/**
 * Purpose: Unified engine service coordinating binary resolution, quota probes, multi-account AGY pool, and model catalog.
 * Context: Powers /api/engines/*, /api/models/catalog, and PartnerSessionPool binaryPathOverride/extraEnv/geminiDir injection.
 * Exports/Usage: Export EngineService and EngineServiceOptions from './engine-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and sibling ./engines/* modules.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  AgyAccountDeleteResult, AgyAccountLogoutResult, AgyAccountMutationResult, AgyApiFetchModelsRequest,
  AgyApiFetchModelsResponse, AgyApiProviderMutationResult, AgyApiProvidersResponse, AgyApiProviderStoredProfile,
  AgyApiProviderUpsertRequest, AgyBrowserLoginResult, AgyCancelBrowserLoginResult, AgyHeadlessLoginCompleteResult,
  AgyHeadlessLoginStartResult, AgyPoolStrategy, AntigravityAccountsSnapshot, CatalogModelEntry,
  ClaudeFetchModelsRequest, ClaudeFetchModelsResponse, ClaudeProviderMutationResult, ClaudeProvidersResponse,
  ClaudeProviderUpsertRequest, EngineRuntimeStatus, EnginesStatusSnapshot, ImportAgyBatchResult,
  ImportAntigravityTokenInput, ImportAntigravityTokenResult, ImportClaudeConfigInput, ImportClaudeConfigResult,
  ImportLocalAntigravityTokenInput, ImportLocalAntigravityTokenResult, LocalClaudeProviderSummary,
  ModelsCatalogResponse, UpdateAgyAccountInput, UpdateAgyModelsInput, UpdateAgyModelsResult, UpdateEnginePathsInput,
} from '../contracts.ts';
import { importAntigravityTokenBatch, importLocalAntigravityAccounts } from './agy-account-import.ts';
import { selectAgyCatalogProbeAccounts } from './agy-account-allocation.ts';
import { AgyAccountPool, computeAgyAccountStatus, type AgyLaunchIsolation } from './agy-account-pool.ts';
import { type AgyIdentityPaths, type AgyUsageProbeResult } from './agy-account-usage.ts';
import { AgyApiProviderService } from './agy-api-provider-service.ts';
import { AgyBrowserLoginCoordinator, type AgyLoginAuthFn, type AgyLoginProbeFn } from './agy-browser-login.ts';
import { AgyHeadlessLoginCoordinator, type AgyCliLoginStatusFn, type AgyCliLogoutFn, type AgyHeadlessSpawnFn } from './agy-cli-login.ts';
import { buildAgyAccountCliEnv, buildAgyRuntimeStatus, buildIsolatedAgyExtraEnv, clearIsolatedAgyAuthFiles, ensureIsolatedAgyDirs, readHostAgyCredentialForImport, resolveAccountAgyAuthPaths, resolveIsolatedAgyAuthPaths, writeIsolatedGoogleAccountEmail, type IsolatedAgyAuthPaths } from './agy-isolated-auth.ts';
import { AntigravityTokenError, importAntigravityTokenWithRollback, maskSecretToken, type VerifyAntigravityTokenFn } from './agy-token-import.ts';
import { isBinaryInPath, probeEngineVersion, resolveEngineBinary, type BinaryResolverOptions } from './binary-resolver.ts';
import { isClaudeHarnessEnabledInConfig } from './claude-availability-guard.ts';
import { resolveRetainedClaudeDiscovery } from './claude-canonical-models.ts';
import { buildProviderAwareClaudeModels, discoverClaudeCatalogEntries, isCustomClaudeProvider } from './claude-model-catalog.ts';
import type { ClaudeProviderProbePaths } from './claude-provider-import.ts';
import { ClaudeProviderService } from './claude-provider-service.ts';
import { readPersistedEnginesCache, resolveClaudeExtraEnv, writePersistedEnginesCache, type LastKnownAgyQuota, type PersistedEnginesCache } from './claude-relay-usage.ts';
import { EngineConfigStore, type PersistedEngineConfig } from './engine-store.ts';
import { resolveIsolatedClaudeHomeEnv } from './harness-runtime-isolation.ts';
import { applyAgyDisabledModelIds, buildModelsCatalog, buildSyncFallbackCatalog, type ProbeAgyModelsFn, type ProbeClaudeModelsFn } from './model-catalog.ts';
import { diagnoseDeadAgyCatalogError, type DeadAgyCatalogDiagnosis } from './agy-dead-catalog-guard.ts';

const CATALOG_SCHEMA_VERSION = 4;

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
  readonly runAgyLoginProbeFn?: AgyLoginProbeFn;
  readonly runAgyLoginAuthFn?: AgyLoginAuthFn;
  readonly spawnAgyHeadlessFn?: AgyHeadlessSpawnFn;
  readonly checkAgyLoginStatusFn?: AgyCliLoginStatusFn;
  readonly runAgyLogoutFn?: AgyCliLogoutFn;
  readonly onAgyAccountLoggedOut?: (accountId: string) => Promise<number> | number;
  readonly onDeadAgyCatalog?: (diagnosis: DeadAgyCatalogDiagnosis) => Promise<number | void> | number | void;
  readonly fetchFn?: typeof fetch;
}

function hasBrokerCommandOverride(harness: HarnessId, brokerEnv?: Readonly<Record<string, string>>): boolean {
  if (harness === 'agy') return Boolean(brokerEnv?.MBOT_AGY_COMMAND || process.env.MBOT_AGY_COMMAND);
  return Boolean(brokerEnv?.MBOT_CLAUDE_COMMAND || process.env.MBOT_CLAUDE_COMMAND);
}

export class EngineService {
  readonly #store: EngineConfigStore;
  readonly #workspaceRoot: string;
  readonly #options: EngineServiceOptions;
  readonly #agyIsolatedPaths: IsolatedAgyAuthPaths;
  readonly #cacheFilePath: string;
  readonly #claudeService: ClaudeProviderService;
  readonly #agyApiService: AgyApiProviderService;
  readonly agyAccountPool: AgyAccountPool;
  readonly agyBrowserLogin: AgyBrowserLoginCoordinator;
  readonly agyHeadlessLogin: AgyHeadlessLoginCoordinator;
  #onAgyAccountLoggedOut?: (accountId: string) => Promise<number> | number;
  #onDeadAgyCatalog?: (diagnosis: DeadAgyCatalogDiagnosis) => Promise<number | void> | number | void;
  #statusCache?: EnginesStatusSnapshot;
  #catalogCache?: ModelsCatalogResponse;
  #cachedAgyProbe?: { binaryPath: string | null; models: readonly CatalogModelEntry[]; agyModes: readonly string[]; subscriptionTier: string | null };
  #cachedClaudeProbe?: { cacheKey: string; models: readonly CatalogModelEntry[] };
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
    this.agyAccountPool = new AgyAccountPool({ stateDir: options.stateDir, store: this.#store });
    this.agyBrowserLogin = new AgyBrowserLoginCoordinator({
      workspaceRoot: this.#workspaceRoot, pool: this.agyAccountPool, getBinaryPath: () => this.resolveAgyBinaryPath(),
      runProbe: options.runAgyLoginProbeFn, runAuthSession: options.runAgyLoginAuthFn,
    });
    this.#onAgyAccountLoggedOut = options.onAgyAccountLoggedOut;
    this.#onDeadAgyCatalog = options.onDeadAgyCatalog;
    this.agyHeadlessLogin = new AgyHeadlessLoginCoordinator({
      workspaceRoot: this.#workspaceRoot, pool: this.agyAccountPool, getBinaryPath: () => this.resolveAgyBinaryPath(),
      getVersion: () => { const p = this.resolveAgyBinaryPath(); return this.probeVersion(p, Boolean(p)); },
      getBrowserLoginStatus: () => this.agyBrowserLogin.getStatus(), spawnFn: options.spawnAgyHeadlessFn,
      checkStatusFn: options.checkAgyLoginStatusFn, runLogoutFn: options.runAgyLogoutFn,
    });
    this.#claudeService = new ClaudeProviderService({
      store: this.#store, stateDir: options.stateDir, claudeProbePaths: options.claudeProbePaths, binaryOptions: options.binaryOptions,
      fetchFn: options.fetchFn, probeVersion: (binPath, installed) => this.probeVersion(binPath, installed),
    });
    this.#agyApiService = new AgyApiProviderService({ store: this.#store, fetchFn: options.fetchFn });
  }

  get configStore(): EngineConfigStore { return this.#store; }
  isClaudeHarnessAvailable(): boolean { return isClaudeHarnessEnabledInConfig(this.#store.getConfig()); }
  setOnAgyAccountLoggedOut(cb: ((accountId: string) => Promise<number> | number) | undefined): void { this.#onAgyAccountLoggedOut = cb; }
  setOnDeadAgyCatalog(cb: EngineServiceOptions['onDeadAgyCatalog']): void { this.#onDeadAgyCatalog = cb; }
  async handleDeadAgyCatalogRuntime(errOrDiagnosis: unknown): Promise<number> {
    const diag = diagnoseDeadAgyCatalogError(errOrDiagnosis);
    if (!diag) return 0;
    this.#cachedAgyProbe = undefined; this.clearCatalogCache();
    const res = this.#onDeadAgyCatalog ? await Promise.resolve(this.#onDeadAgyCatalog(diag)).catch(() => 0) : 0;
    return typeof res === 'number' && Number.isFinite(res) ? Math.max(0, Math.floor(res)) : 0;
  }

  private resolveAgyBinaryPath(): string | null {
    const bin = resolveEngineBinary('agy', this.#store.getConfig().agyCustomPath, this.#options.binaryOptions);
    return bin.installed ? bin.binaryPath : null;
  }

  private resolveHostHomeDir(): string { return this.#options.hostHomeDir ?? this.#options.binaryOptions?.homeDir ?? os.homedir(); }

  getBinaryPathOverride(harness: HarnessId): string | undefined {
    const custom = this.#store.getBinaryPathOverride(harness);
    if (custom) return custom;
    if (hasBrokerCommandOverride(harness, this.#options.brokerEnv)) return undefined;
    const env = this.#options.binaryOptions?.env ?? process.env;
    if (isBinaryInPath(harness, env)) return undefined;
    const resolved = resolveEngineBinary(harness, null, this.#options.binaryOptions);
    return resolved.installed && resolved.binaryPath ? resolved.binaryPath : undefined;
  }

  getExtraEnv(harness: HarnessId): Record<string, string> | undefined {
    if (harness === 'agy') {
      const cfg = this.#store.getConfig();
      if (cfg.agyAccounts.length > 0) {
        const selected = selectAgyCatalogProbeAccounts(cfg.agyAccounts, cfg.activeAgyAccountId)[0]
          ?? this.agyAccountPool.selectAccount() ?? cfg.agyAccounts.find((a) => a.loggedOut !== true);
        if (selected) return buildAgyAccountCliEnv(resolveAccountAgyAuthPaths(this.agyAccountPool.stateDir, selected.id).accountDir);
      }
      ensureIsolatedAgyDirs(this.#agyIsolatedPaths);
      return buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths);
    }
    if (!this.isClaudeHarnessAvailable()) return undefined;
    const baseEnv = resolveClaudeExtraEnv({ explicit: this.#store.buildEngineExtraEnv(harness), activeProvider: this.#store.getActiveClaudeProvider(), claudeSettingsPath: this.#options.claudeProbePaths?.claudeSettingsPath, homeDir: this.#options.binaryOptions?.homeDir });
    const hostClaudeDir = this.#options.binaryOptions?.homeDir ? path.join(this.#options.binaryOptions.homeDir, '.claude') : undefined;
    const isolatedEnv = resolveIsolatedClaudeHomeEnv(this.agyAccountPool.stateDir, baseEnv, { hostClaudeDir, processEnv: this.#options.binaryOptions?.env });
    return isolatedEnv ? { ...(baseEnv ?? {}), ...isolatedEnv } : baseEnv;
  }

  invalidateCaches(): void {
    this.#statusEpoch += 1; this.#catalogEpoch += 1;
    this.#statusCache = undefined; this.#catalogCache = undefined; this.#cachedAgyProbe = undefined; this.#cachedClaudeProbe = undefined;
    this.#statusInFlight = undefined; this.#statusRefreshInFlight = undefined; this.#catalogInFlight = undefined;
    if (this.#lastKnownAgyQuota) { this.savePersistedCache(); return; }
    try { fs.rmSync(this.#cacheFilePath, { force: true }); } catch { /* Ignore cache removal errors. */ }
  }

  private hasAnyAgyToken(cfg: PersistedEngineConfig): boolean {
    return cfg.agyAccounts.length > 0 || (cfg.agyUseImportedTokenFile && fs.existsSync(this.#agyIsolatedPaths.tokenFilePath));
  }

  hasReadyAgyCredential(): boolean {
    this.agyAccountPool.ensureMigrated();
    const cfg = this.#store.getConfig();
    if (cfg.agyAccounts.length > 0) return cfg.agyAccounts.some((acc) => computeAgyAccountStatus(acc) === 'ready');
    if (cfg.agyUseImportedTokenFile && fs.existsSync(this.#agyIsolatedPaths.tokenFilePath)) return true;
    return Boolean(this.#statusCache?.agy.loggedIn && this.#statusCache.agy.authSource !== 'unauthenticated');
  }

  private hydrateCachedStatus(raw: PersistedEnginesCache, hasToken: boolean): void {
    if (this.#statusCache || !raw.status?.agy || !raw.status?.claude) return;
    if (!hasToken && raw.status.agy.loggedIn) return;
    if (!this.isClaudeHarnessAvailable() && raw.status.claude.loggedIn) return;
    this.#statusCache = raw.status;
    if (this.#cachedTier === null && raw.status.agy.subscriptionTier) this.#cachedTier = raw.status.agy.subscriptionTier;
  }

  private hydrateCachedQuota(raw: PersistedEnginesCache, hasToken: boolean): void {
    if (!hasToken || this.#lastKnownAgyQuota || !Array.isArray(raw.lastKnownAgyQuota?.quotaGroups)) return;
    this.#lastKnownAgyQuota = raw.lastKnownAgyQuota;
    if (this.#cachedTier === null && raw.lastKnownAgyQuota.subscriptionTier) this.#cachedTier = raw.lastKnownAgyQuota.subscriptionTier;
  }

  private hydrateCatalogAndQuota(raw: PersistedEnginesCache, hasToken: boolean): void {
    const hasStaleClaude = !this.isClaudeHarnessAvailable() && Boolean(raw.catalog?.models?.some((m) => m.engine === 'claude-code'));
    if (!this.#catalogCache && raw.catalogSchemaVersion === CATALOG_SCHEMA_VERSION && Array.isArray(raw.catalog?.models) && !hasStaleClaude) {
      this.#catalogCache = raw.catalog;
    }
    this.hydrateCachedQuota(raw, hasToken);
  }

  private loadPersistedCache(): void {
    if (this.#statusCache && this.#catalogCache && this.#lastKnownAgyQuota) return;
    const raw = readPersistedEnginesCache(this.#cacheFilePath);
    const hasToken = this.hasAnyAgyToken(this.#store.getConfig());
    this.hydrateCachedStatus(raw, hasToken);
    this.hydrateCatalogAndQuota(raw, hasToken);
  }

  private savePersistedCache(): void {
    writePersistedEnginesCache(this.#cacheFilePath, {
      catalogSchemaVersion: CATALOG_SCHEMA_VERSION,
      ...(this.#statusCache ? { status: this.#statusCache } : {}),
      ...(this.#catalogCache ? { catalog: this.#catalogCache } : {}),
      ...(this.#lastKnownAgyQuota ? { lastKnownAgyQuota: this.#lastKnownAgyQuota } : {}),
    });
  }

  private clearCatalogCache(): void { this.loadPersistedCache(); this.#catalogEpoch += 1; this.#catalogCache = undefined; this.#catalogInFlight = undefined; this.savePersistedCache(); }

  private async refreshClaudeStatusOnly(): Promise<EngineRuntimeStatus> {
    this.clearCatalogCache(); this.#statusEpoch += 1; this.#statusInFlight = undefined; this.#statusRefreshInFlight = undefined;
    const claude = await this.#claudeService.buildStatus();
    const agy = this.#statusCache?.agy ?? (await this.buildAgyStatus({ probeUsage: false }));
    this.#statusCache = { agy, claude }; this.savePersistedCache(); return claude;
  }

  async getEnginesStatus(options?: { refresh?: boolean }): Promise<EnginesStatusSnapshot> {
    this.loadPersistedCache();
    const refresh = options?.refresh === true;
    if (!refresh && this.#statusCache) return this.#statusCache;
    if (!refresh && this.#statusInFlight) return this.#statusInFlight;
    if (refresh && this.#statusRefreshInFlight) return this.#statusRefreshInFlight;
    if (refresh) this.#statusEpoch += 1;
    const epoch = this.#statusEpoch;
    const probePromise = (async () => {
      const [agy, claude] = await Promise.all([this.buildAgyStatus({ probeUsage: refresh }), this.#claudeService.buildStatus()]);
      const snapshot: EnginesStatusSnapshot = { agy, claude };
      if (this.#statusEpoch === epoch) { this.#statusCache = snapshot; this.savePersistedCache(); }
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
    ensureIsolatedAgyDirs(this.#agyIsolatedPaths);
    const result = await importAntigravityTokenWithRollback({
      rawToken: opts.rawToken, tokenFilePath: this.#agyIsolatedPaths.tokenFilePath,
      binaryPath: this.resolveAgyBinaryPath(), cwd: this.#workspaceRoot,
      extraEnv: buildIsolatedAgyExtraEnv(this.#agyIsolatedPaths), skipLiveVerify: opts.skipLiveVerify,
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
    const { result, statuses } = await this.executeAgyTokenImport({ rawToken: input.rawToken, skipLiveVerify: input.skipLiveVerify });
    const tok = result.parsed.normalized;
    return {
      status: statuses.agy, wasAutoCompleted: result.parsed.wasAutoCompleted,
      previewToken: { auth_method: tok.auth_method, token_type: tok.token.token_type, expiry: tok.token.expiry ?? '1970-01-01T00:00:00Z', maskedRefreshToken: maskSecretToken(tok.token.refresh_token) },
    };
  }

  async importLocalAntigravityToken(input?: ImportLocalAntigravityTokenInput): Promise<ImportLocalAntigravityTokenResult> {
    const candidate = readHostAgyCredentialForImport(this.resolveHostHomeDir());
    const { result, resolvedEmail, statuses } = await this.executeAgyTokenImport({ rawToken: candidate.rawToken, emailHint: candidate.email, skipLiveVerify: input?.skipLiveVerify });
    return { imported: true, source: candidate.source, maskedToken: maskSecretToken(result.parsed.normalized.token.refresh_token), email: statuses.agy.email ?? resolvedEmail, status: statuses.agy };
  }

  async resetAntigravityAuth(): Promise<EnginesStatusSnapshot & { readonly status: EngineRuntimeStatus }> {
    clearIsolatedAgyAuthFiles(this.#agyIsolatedPaths); this.#store.setAgyUseImportedTokenFile(false);
    this.#cachedTier = null; this.#lastKnownAgyQuota = undefined; this.invalidateCaches();
    const snapshot = await this.getEnginesStatus({ refresh: true });
    return { ...snapshot, status: snapshot.agy };
  }

  getAgyAccountsSnapshot(): AntigravityAccountsSnapshot {
    return this.agyAccountPool.getSnapshot(this.agyBrowserLogin.getStatus(), undefined, this.agyHeadlessLogin.getStatus());
  }

  async importAgyTokens(input: { rawTokens: string; label?: string; skipVerify?: boolean }): Promise<ImportAgyBatchResult> {
    const res = await importAntigravityTokenBatch(this.agyAccountPool, { ...input, binaryPath: this.resolveAgyBinaryPath(), cwd: this.#workspaceRoot, verifyFn: this.#options.verifyAntigravityTokenFn, browserLogin: this.agyBrowserLogin.getStatus() });
    if (res.importedCount > 0) this.invalidateCaches();
    return res;
  }
  async importLocalAgyAccounts(input?: { skipVerify?: boolean }): Promise<ImportAgyBatchResult> {
    const res = await importLocalAntigravityAccounts(this.agyAccountPool, { hostHomeDir: this.resolveHostHomeDir(), binaryPath: this.resolveAgyBinaryPath(), cwd: this.#workspaceRoot, skipVerify: input?.skipVerify, verifyFn: this.#options.verifyAntigravityTokenFn, browserLogin: this.agyBrowserLogin.getStatus() });
    if (res.importedCount > 0) this.invalidateCaches();
    return res;
  }
  async startAgyBrowserLogin(input?: { label?: string; timeoutMs?: number }): Promise<AgyBrowserLoginResult> {
    const res = await this.agyBrowserLogin.startLogin(input); this.invalidateCaches(); return res;
  }
  cancelAgyBrowserLogin(): AgyCancelBrowserLoginResult { return this.agyBrowserLogin.cancelLogin(); }
  startAgyHeadlessLogin(input?: { label?: string; timeoutMs?: number }): Promise<AgyHeadlessLoginStartResult> { return this.agyHeadlessLogin.startLogin(input); }
  async completeAgyHeadlessLogin(input: { sessionId?: string; code: string }): Promise<AgyHeadlessLoginCompleteResult> {
    const res = await this.agyHeadlessLogin.submitCode(input); this.invalidateCaches(); return res;
  }
  cancelAgyHeadlessLogin(): { cancelled: boolean; snapshot: AntigravityAccountsSnapshot } { return this.agyHeadlessLogin.cancelLogin(); }
  async logoutAgyAccount(id: string): Promise<AgyAccountLogoutResult> {
    this.agyAccountPool.ensureMigrated();
    if (!this.#store.getAgyAccount(id)) throw new AntigravityTokenError(404, 'AGY_ACCOUNT_NOT_FOUND', `Antigravity account not found: ${id}`);
    const paths = resolveAccountAgyAuthPaths(this.agyAccountPool.stateDir, id);
    await this.agyHeadlessLogin.logoutAccount({ binaryPath: this.resolveAgyBinaryPath(), accountDir: paths.accountDir, tokenPath: paths.tokenPath, googleAccountsPath: paths.googleAccountsPath });
    this.agyAccountPool.markAccountLoggedOut(id);
    const retiredRaw = this.#onAgyAccountLoggedOut ? await this.#onAgyAccountLoggedOut(id) : 0;
    const retiredSessions = Number.isFinite(retiredRaw) ? Math.max(0, Math.floor(retiredRaw)) : 0;
    if (!this.hasReadyAgyCredential()) { this.#lastKnownAgyQuota = undefined; this.#cachedTier = null; }
    this.invalidateCaches();
    return { accountId: id, loggedOut: true, retiredSessions, snapshot: this.getAgyAccountsSnapshot() };
  }
  updateAgyAccount(id: string, patch: UpdateAgyAccountInput): AgyAccountMutationResult { return this.agyAccountPool.updateAccount(id, patch, this.agyBrowserLogin.getStatus()); }
  deleteAgyAccount(id: string): AgyAccountDeleteResult { const res = this.agyAccountPool.deleteAccount(id, this.agyBrowserLogin.getStatus()); this.invalidateCaches(); return res; }
  updateAgyPoolStrategy(strategy: AgyPoolStrategy): AntigravityAccountsSnapshot { return this.agyAccountPool.updatePoolStrategy(strategy, this.agyBrowserLogin.getStatus()); }
  reorderAgyAccounts(orderedIds: readonly string[]): AntigravityAccountsSnapshot { return this.agyAccountPool.reorderAccounts(orderedIds, this.agyBrowserLogin.getStatus()); }
  async refreshAgyAccountUsage(id: string, options?: { force?: boolean; nowMs?: number; skipTierProbeIfKnown?: boolean }): Promise<AgyAccountMutationResult> {
    const prev = this.#store.getAgyAccount(id);
    const verifyFn = this.#options.verifyAntigravityTokenFn;
    const probeTierFn = verifyFn
      ? (input: { binaryPath: string; tokenPath: string; cwd: string; extraEnv: Record<string, string> }) =>
          verifyFn({ binaryPath: input.binaryPath, tokenFilePath: input.tokenPath, cwd: input.cwd, extraEnv: input.extraEnv })
      : undefined;
    const res = await this.agyAccountPool.refreshAccountUsage(
      id, this.resolveAgyBinaryPath(), this.#options.probeAgyUsageFn, this.agyBrowserLogin.getStatus(),
      { ...options, cwd: this.#workspaceRoot, ...(probeTierFn ? { probeTierFn } : {}) },
    );
    if (prev && (res.account.subscriptionTier !== prev.subscriptionTier || res.account.plan !== prev.plan)) {
      this.#cachedTier = null;
      this.invalidateCaches();
    }
    return res;
  }
  resolveAgyLaunchIsolation(preferredAccountId?: string, modelId?: string | null): AgyLaunchIsolation | null { return this.agyAccountPool.resolveLaunchIsolation(preferredAccountId, modelId); }

  async updateAgyModels(input: UpdateAgyModelsInput): Promise<UpdateAgyModelsResult> {
    this.loadPersistedCache();
    const updated = input.disabledModelIds !== undefined ? this.#store.setAgyDisabledModelIds(input.disabledModelIds) : this.#store.toggleAgyModel(input.modelId!, Boolean(input.enabled));
    const disabled = [...updated.agyDisabledModelIds];
    if (this.#statusCache) this.#statusCache = { ...this.#statusCache, agy: { ...this.#statusCache.agy, disabledModelIds: disabled } };
    if (this.#catalogCache) {
      this.#catalogCache = this.finalizeCatalog({ ...this.#catalogCache, fromCache: true }, updated);
      this.savePersistedCache();
      return { disabledModelIds: disabled, catalog: this.#catalogCache };
    }
    this.savePersistedCache();
    return { disabledModelIds: disabled, catalog: await this.getModelsCatalog() };
  }

  async listLocalClaudeProviders(): Promise<LocalClaudeProviderSummary[]> { return this.#claudeService.listLocal(); }
  async listClaudeProviders(): Promise<ClaudeProvidersResponse> { return this.#claudeService.listProviders(); }
  async upsertClaudeProvider(input: ClaudeProviderUpsertRequest): Promise<ClaudeProviderMutationResult> {
    return this.#claudeService.upsert(input, { cachedClaudeStatus: this.#statusCache?.claude, clearCatalogCache: () => this.clearCatalogCache(), refreshStatus: () => this.refreshClaudeStatusOnly() });
  }
  async activateClaudeProvider(providerId: string): Promise<ClaudeProviderMutationResult> { return this.#claudeService.activate(providerId, () => this.refreshClaudeStatusOnly()); }
  async deleteClaudeProvider(providerId: string): Promise<ClaudeProvidersResponse & { readonly deletedId: string; readonly status: EngineRuntimeStatus }> { return this.#claudeService.remove(providerId, () => this.refreshClaudeStatusOnly()); }
  async fetchClaudeProviderModels(input: ClaudeFetchModelsRequest): Promise<ClaudeFetchModelsResponse> { return this.#claudeService.fetchModels(input); }
  async importClaudeConfig(input: ImportClaudeConfigInput): Promise<ImportClaudeConfigResult> { return this.#claudeService.importConfig(input, () => this.refreshClaudeStatusOnly()); }

  private refreshCatalogOnly(): Promise<ModelsCatalogResponse> { this.clearCatalogCache(); return this.getModelsCatalog(); }
  listAgyApiProviders(): AgyApiProvidersResponse { return { providers: this.#agyApiService.listProviders() }; }
  getStoredAgyApiProvider(id: string): AgyApiProviderStoredProfile | undefined { return this.#agyApiService.getStoredProvider(id); }
  resolveAgyApiProviderEnv(providerId: string): Record<string, string> | undefined { return this.#agyApiService.resolveDirectEnv(providerId); }
  async upsertAgyApiProvider(input: AgyApiProviderUpsertRequest): Promise<AgyApiProviderMutationResult> { return this.#agyApiService.upsertWithCatalog(input, () => this.refreshCatalogOnly()); }
  async toggleAgyApiProvider(id: string, enabled: boolean): Promise<AgyApiProviderMutationResult> { return this.#agyApiService.toggleWithCatalog(id, enabled, () => this.refreshCatalogOnly()); }
  async deleteAgyApiProvider(id: string): Promise<AgyApiProviderMutationResult> { return this.#agyApiService.deleteWithCatalog(id, () => this.refreshCatalogOnly()); }
  async fetchAgyApiProviderModels(input: AgyApiFetchModelsRequest): Promise<AgyApiFetchModelsResponse> { return this.#agyApiService.fetchModels(input); }

  private async buildCatalogSnapshot(refresh?: boolean): Promise<{ response: ModelsCatalogResponse; subscriptionTier: string | null; deadCatalogDiagnosis?: DeadAgyCatalogDiagnosis }> {
    const cfg = this.#store.getConfig();
    const activeProvider = this.#store.getActiveClaudeProvider();
    const claudeExtraEnv = this.getExtraEnv('claude-code');
    const agyBin = resolveEngineBinary('agy', cfg.agyCustomPath, this.#options.binaryOptions);
    const claudeBin = resolveEngineBinary('claude-code', cfg.claudeCustomPath, this.#options.binaryOptions);
    const claudeDisabled = !this.isClaudeHarnessAvailable();
    const discoveredClaude = claudeDisabled ? [] : await discoverClaudeCatalogEntries({
      activeProvider, claudeExtraEnv, binaryPath: claudeBin.binaryPath, installed: claudeBin.installed,
      cwd: this.#workspaceRoot, refresh, probeClaudeModelsFn: this.#options.probeClaudeModelsFn, fetchFn: this.#options.fetchFn,
    });
    const claudeProbeKey = `${claudeBin.binaryPath ?? ''}::${activeProvider?.id ?? ''}::${claudeExtraEnv?.ANTHROPIC_BASE_URL ?? ''}`;
    const retained = !claudeDisabled && !isCustomClaudeProvider(activeProvider)
      ? resolveRetainedClaudeDiscovery({ discovered: discoveredClaude, cacheKey: claudeProbeKey, cachedProbe: this.#cachedClaudeProbe, cachedCatalog: this.#catalogCache })
      : { models: discoveredClaude, nextCached: this.#cachedClaudeProbe };
    this.#cachedClaudeProbe = retained.nextCached;
    const claudeModels = claudeDisabled ? [] : buildProviderAwareClaudeModels({
      claudeInstalled: claudeBin.installed, customModel: activeProvider?.modelSlots?.defaultModel ?? cfg.claudeOverride?.model,
      discoveredModels: retained.models, activeProvider, extraEnv: claudeExtraEnv,
      env: this.#options.binaryOptions?.env, claudeSettingsPath: this.#options.claudeProbePaths?.claudeSettingsPath, homeDir: this.#options.binaryOptions?.homeDir,
    });
    const agyExtraEnvs = cfg.agyAccounts.length > 0 ? selectAgyCatalogProbeAccounts(cfg.agyAccounts, cfg.activeAgyAccountId).map((a) => buildAgyAccountCliEnv(resolveAccountAgyAuthPaths(this.agyAccountPool.stateDir, a.id).accountDir)) : undefined;
    const reuseAgy = !refresh && this.#cachedAgyProbe && this.#cachedAgyProbe.binaryPath === agyBin.binaryPath ? this.#cachedAgyProbe : undefined;
    const built = await buildModelsCatalog({
      agyBinaryPath: agyBin.binaryPath, agyInstalled: agyBin.installed, agyExtraEnv: this.getExtraEnv('agy'), agyExtraEnvs,
      agyDisabledModelIds: cfg.agyDisabledModelIds, agyApiProviders: cfg.agyApiProviders, claudeInstalled: claudeBin.installed, cwd: this.#workspaceRoot,
      probeAgyFn: reuseAgy ? async () => ({ models: reuseAgy.models, agyModes: reuseAgy.agyModes, subscriptionTier: reuseAgy.subscriptionTier }) : this.#options.probeAgyModelsFn,
      claudeModels,
    });
    if (built.deadCatalogDiagnosis) { this.#cachedAgyProbe = undefined; void Promise.resolve(this.#onDeadAgyCatalog?.(built.deadCatalogDiagnosis)).catch(() => {}); }
    else if (!reuseAgy) { this.#cachedAgyProbe = { binaryPath: agyBin.binaryPath, models: built.response.models.filter((m) => m.engine === 'agy' && !m.providerId), agyModes: built.response.agyModes, subscriptionTier: built.subscriptionTier }; }
    return built;
  }

  private finalizeCatalog(catalog: ModelsCatalogResponse, cfg: PersistedEngineConfig): ModelsCatalogResponse {
    const withDisabled = applyAgyDisabledModelIds(catalog, cfg.agyDisabledModelIds);
    return this.isClaudeHarnessAvailable() ? withDisabled : { ...withDisabled, models: withDisabled.models.filter((m) => m.engine !== 'claude-code') };
  }

  getCachedModelsCatalog(): ModelsCatalogResponse {
    this.loadPersistedCache();
    const cfg = this.#store.getConfig();
    if (this.#catalogCache) return this.finalizeCatalog({ ...this.#catalogCache, fromCache: true }, cfg);
    const claudeDisabled = !this.isClaudeHarnessAvailable();
    return buildSyncFallbackCatalog(this.#store.getActiveClaudeProvider(), cfg.claudeOverride?.model, cfg.agyDisabledModelIds, cfg.agyApiProviders, claudeDisabled);
  }

  async getModelsCatalog(options?: { refresh?: boolean }): Promise<ModelsCatalogResponse> {
    this.loadPersistedCache();
    const cfg = this.#store.getConfig();
    if (!options?.refresh && this.#catalogCache) return this.finalizeCatalog({ ...this.#catalogCache, fromCache: true }, cfg);
    if (this.#catalogInFlight) return this.#catalogInFlight;
    const epoch = this.#catalogEpoch;
    const probePromise = this.buildCatalogSnapshot(options?.refresh)
      .then((built) => {
        if (this.#catalogEpoch === epoch && !built.deadCatalogDiagnosis) {
          if (built.subscriptionTier) this.#cachedTier = built.subscriptionTier;
          this.#catalogCache = built.response;
          this.savePersistedCache();
        }
        return built.response;
      })
      .finally(() => { if (this.#catalogInFlight === probePromise) this.#catalogInFlight = undefined; });
    this.#catalogInFlight = probePromise;
    return probePromise;
  }

  private async probeVersion(binaryPath: string | null, installed: boolean): Promise<string | null> {
    if (!installed || !binaryPath) return null;
    return this.#options.probeVersionFn ? this.#options.probeVersionFn(binaryPath) : probeEngineVersion(binaryPath, this.#options.binaryOptions?.env);
  }

  private async buildAgyStatus(options: { probeUsage: boolean }): Promise<EngineRuntimeStatus> {
    const cfg = this.#store.getConfig();
    const bin = resolveEngineBinary('agy', cfg.agyCustomPath, this.#options.binaryOptions);
    const version = await this.probeVersion(bin.binaryPath, bin.installed);
    const nonLoggedOut = cfg.agyAccounts.filter((a) => a.loggedOut !== true);
    const selectedPoolAccount = nonLoggedOut.length > 0 ? (selectAgyCatalogProbeAccounts(nonLoggedOut, cfg.activeAgyAccountId)[0] ?? nonLoggedOut[0]) : null;
    const outcome = await buildAgyRuntimeStatus({
      bin, version, stateDir: this.agyAccountPool.stateDir, isolatedPaths: this.#agyIsolatedPaths,
      useImportedTokenFile: cfg.agyAccounts.length === 0 && cfg.agyUseImportedTokenFile, disabledModelIds: cfg.agyDisabledModelIds,
      selectedPoolAccount, cachedTier: this.#cachedTier, lastKnownQuota: this.#lastKnownAgyQuota,
      probeUsage: options.probeUsage, probeAgyUsageFn: this.#options.probeAgyUsageFn,
    });
    this.#lastKnownAgyQuota = outcome.nextLastKnownQuota;
    return outcome.status;
  }
}
