/**
 * Purpose: Claude Code provider profile CRUD, endpoint model discovery, and status resolution helpers.
 * Context: Extracted from engine-service.ts to keep EngineService compact (<= 450L) and cleanly modularized.
 * Exports/Usage: Export ClaudeProviderService from './claude-provider-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and sibling ./claude-* / ./engine-store.ts modules.
 */
import type {
  ClaudeFetchModelsRequest,
  ClaudeFetchModelsResponse,
  ClaudeProviderMutationResult,
  ClaudeProvidersResponse,
  ClaudeProviderUpsertRequest,
  EngineRuntimeStatus,
  ImportClaudeConfigInput,
  ImportClaudeConfigResult,
  LocalClaudeProviderSummary,
  ParsedClaudeEnvConfig,
} from '../contracts.ts';
import { resolveEngineBinary, type BinaryResolverOptions } from './binary-resolver.ts';
import { fetchClaudeModelsFromEndpoint } from './claude-model-catalog.ts';
import {
  ClaudeConfigImportError,
  parseClaudeEnvOrJsonSnippet,
  resolveLocalClaudeProviderById,
  scanLocalClaudeProviders,
  type ClaudeProviderProbePaths,
} from './claude-provider-import.ts';
import {
  buildClaudeProviderFromUpsert,
  buildClaudeRuntimeStatus,
  redactClaudeProviderProfile,
  toClaudeOverrideFromParsed,
} from './claude-relay-usage.ts';
import type { EngineConfigStore } from './engine-store.ts';

export class ClaudeProviderService {
  readonly #store: EngineConfigStore;
  readonly #stateDir?: string;
  readonly #probePaths?: ClaudeProviderProbePaths;
  readonly #binaryOptions?: BinaryResolverOptions;
  readonly #fetchFn?: typeof fetch;
  readonly #probeVersion: (binaryPath: string | null, installed: boolean) => Promise<string | null>;

  constructor(options: {
    store: EngineConfigStore;
    stateDir?: string;
    claudeProbePaths?: ClaudeProviderProbePaths;
    binaryOptions?: BinaryResolverOptions;
    fetchFn?: typeof fetch;
    probeVersion: (binaryPath: string | null, installed: boolean) => Promise<string | null>;
  }) {
    this.#store = options.store;
    this.#stateDir = options.stateDir;
    this.#probePaths = options.claudeProbePaths;
    this.#binaryOptions = options.binaryOptions;
    this.#fetchFn = options.fetchFn;
    this.#probeVersion = options.probeVersion;
  }

  listLocal(): LocalClaudeProviderSummary[] {
    return scanLocalClaudeProviders(this.#probePaths);
  }

  listProviders(): ClaudeProvidersResponse {
    const cfg = this.#store.getConfig();
    return {
      providers: cfg.claudeProviders.map((p) => redactClaudeProviderProfile(p, cfg.activeClaudeProviderId)),
      activeProviderId: cfg.activeClaudeProviderId,
    };
  }

  async upsert(
    input: ClaudeProviderUpsertRequest,
    hooks: {
      cachedClaudeStatus?: EngineRuntimeStatus;
      clearCatalogCache: () => void;
      refreshStatus: () => Promise<EngineRuntimeStatus>;
    },
  ): Promise<ClaudeProviderMutationResult> {
    const cfg = this.#store.getConfig();
    const existing = input.id ? cfg.claudeProviders.find((p) => p.id === input.id) : undefined;
    const nextProfile = buildClaudeProviderFromUpsert(input, existing);
    const updated = this.#store.upsertClaudeProvider(nextProfile, { activate: input.activate });
    const sameConn = Boolean(
      existing &&
      hooks.cachedClaudeStatus &&
      updated.activeClaudeProviderId === cfg.activeClaudeProviderId &&
      existing.baseUrl === nextProfile.baseUrl &&
      existing.authToken === nextProfile.authToken &&
      existing.apiKey === nextProfile.apiKey &&
      existing.providerKind === nextProfile.providerKind,
    );
    const status = sameConn ? (hooks.clearCatalogCache(), hooks.cachedClaudeStatus!) : await hooks.refreshStatus();
    return {
      provider: redactClaudeProviderProfile(nextProfile, updated.activeClaudeProviderId),
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId,
      status,
    };
  }

  async activate(providerId: string, refreshStatus: () => Promise<EngineRuntimeStatus>): Promise<ClaudeProviderMutationResult> {
    const target = this.#store.getConfig().claudeProviders.find((p) => p.id === providerId);
    if (!target) throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${providerId}`);
    const updated = this.#store.activateClaudeProvider(providerId);
    const status = await refreshStatus();
    return {
      provider: redactClaudeProviderProfile(target, updated.activeClaudeProviderId),
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId,
      status,
    };
  }

  async remove(
    providerId: string,
    refreshStatus: () => Promise<EngineRuntimeStatus>,
  ): Promise<ClaudeProvidersResponse & { readonly deletedId: string; readonly status: EngineRuntimeStatus }> {
    if (!this.#store.getConfig().claudeProviders.some((p) => p.id === providerId)) {
      throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${providerId}`);
    }
    const updated = this.#store.deleteClaudeProvider(providerId);
    const status = await refreshStatus();
    return {
      deletedId: providerId,
      providers: updated.claudeProviders.map((p) => redactClaudeProviderProfile(p, updated.activeClaudeProviderId)),
      activeProviderId: updated.activeClaudeProviderId,
      status,
    };
  }

  async fetchModels(input: ClaudeFetchModelsRequest): Promise<ClaudeFetchModelsResponse> {
    const fallback = this.resolveFetchFallbackTarget(input.providerId);
    return fetchClaudeModelsFromEndpoint({
      baseUrl: input.baseUrl ?? fallback?.baseUrl,
      authToken: input.authToken ?? fallback?.authToken,
      apiKey: input.apiKey ?? fallback?.apiKey,
      customHeaders: input.customHeaders ?? fallback?.customHeaders,
      providerKind: input.providerKind ?? fallback?.providerKind,
      fetchFn: this.#fetchFn,
    });
  }

  private resolveFetchFallbackTarget(providerId: string | undefined) {
    if (!providerId) return undefined;
    const stored = this.#store.getConfig().claudeProviders.find((p) => p.id === providerId);
    if (stored) return stored;
    const local = resolveLocalClaudeProviderById(providerId, this.#probePaths)?.config;
    if (!local) throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Claude provider not found: ${providerId}`);
    return local;
  }

  async importConfig(input: ImportClaudeConfigInput, refreshStatus: () => Promise<EngineRuntimeStatus>): Promise<ImportClaudeConfigResult> {
    if (input.clear) {
      this.#store.setClaudeOverride(null);
      const status = await refreshStatus();
      return { status, wasAutoCompleted: false, appliedSource: 'cleared', baseUrl: status.endpointUrl ?? null, maskedCredential: status.maskedApiKey ?? null };
    }
    const resolved = this.resolveImportInput(input);
    this.#store.setClaudeOverride(toClaudeOverrideFromParsed(resolved.parsed, resolved.appliedSource, { name: resolved.name, providerId: input.providerId }));
    const status = await refreshStatus();
    return {
      status,
      wasAutoCompleted: resolved.parsed.wasAutoCompleted,
      appliedSource: resolved.appliedSource,
      baseUrl: resolved.parsed.baseUrl,
      maskedCredential: resolved.parsed.maskedCredential,
      ...(resolved.parsed.model ? { model: resolved.parsed.model } : {}),
    };
  }

  private resolveImportInput(input: ImportClaudeConfigInput): { parsed: ParsedClaudeEnvConfig; appliedSource: 'snippet' | 'local-provider'; name?: string } {
    if (input.providerId) {
      const provider = resolveLocalClaudeProviderById(input.providerId, this.#probePaths);
      if (!provider) throw new ClaudeConfigImportError(404, 'CLAUDE_PROVIDER_NOT_FOUND', `Local Claude provider not found: ${input.providerId}`);
      return { parsed: provider.config, appliedSource: 'local-provider', name: provider.summary.name };
    }
    if (input.rawSnippet !== undefined) return { parsed: parseClaudeEnvOrJsonSnippet(input.rawSnippet), appliedSource: 'snippet' };
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'Provide rawSnippet, providerId, or clear=true.');
  }

  async buildStatus(): Promise<EngineRuntimeStatus> {
    const cfg = this.#store.getConfig();
    const bin = resolveEngineBinary('claude-code', cfg.claudeCustomPath, this.#binaryOptions);
    const version = await this.#probeVersion(bin.binaryPath, bin.installed);
    return buildClaudeRuntimeStatus({
      bin,
      version,
      activeProvider: this.#store.getActiveClaudeProvider(),
      override: cfg.claudeOverride,
      stateDir: this.#stateDir,
      claudeProbePaths: this.#probePaths,
      homeDir: this.#binaryOptions?.homeDir,
      env: this.#binaryOptions?.env,
      fetchFn: this.#fetchFn,
    });
  }
}
