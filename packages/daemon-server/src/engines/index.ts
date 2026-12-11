/**
 * Purpose: Barrel exports for @multiagent/daemon-server Phase 6A/T28 engines, multi-account pool, and model catalog modules.
 * Context: Exposes EngineService, AgyAccountPool, AgyBrowserLoginCoordinator, and pure parsers/resolvers.
 * Exports/Usage: Export EngineService, AgyAccountPool, AgyBrowserLoginCoordinator, parseAntigravityImportToken, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export { EngineConfigStore, type ClaudeOverrideConfig, type PersistedEngineConfig } from './engine-store.ts';
export { ClaudeProviderService } from './claude-provider-service.ts';
export {
  AgyApiProviderError,
  AgyApiProviderService,
  buildDirectGeminiEnv,
  redactAgyApiProvider,
} from './agy-api-provider-service.ts';
export { probeEngineVersion, resolveEngineBinary, type BinaryResolverOptions, type ResolvedBinaryInfo } from './binary-resolver.ts';
export {
  classifyAgyQuotaPool,
  normalizeAgyResetTime,
  parseAgyUsageJson,
  probeAgyUsage,
  readAgyLocalIdentity,
  type AgyIdentityPaths,
  type AgyUsageProbeResult,
} from './agy-account-usage.ts';
export {
  buildAgyAccountAcpIsolation,
  buildAgyAccountCliEnv,
  buildAgyRuntimeStatus,
  buildIsolatedAgyExtraEnv,
  clearIsolatedAgyAuthFiles,
  computeAgyAccountFingerprint,
  ensureIsolatedAgyDirs,
  migrateLegacyAgyHomeIfNeeded,
  readAllHostAgyCredentialsForImport,
  readHostAgyCredentialForImport,
  removeAccountAgyDir,
  resolveAccountAgyAuthPaths,
  resolveAgyStatusFromProbe,
  resolveIsolatedAgyAuthPaths,
  writeAccountAgyTokenAtomic,
  writeIsolatedGoogleAccountEmail,
  type AgyAccountAcpIsolation,
  type AgyAccountAuthPaths,
  type HostAgyAccountCandidate,
  type HostAgyCredentialCandidate,
  type IsolatedAgyAuthPaths,
  type LegacyAgyHomeMigrationResult,
} from './agy-isolated-auth.ts';
export {
  AgyAccountPool,
  computeAgyAccountStatus,
  type AgyAccountUsageProbeFn,
  type AgyLaunchIsolation,
} from './agy-account-pool.ts';
export {
  importAntigravityTokenBatch,
  importLocalAntigravityAccounts,
  splitRawAntigravityTokenBatch,
  verifyAccountAgyTokenViaAcp,
} from './agy-account-import.ts';
export {
  AgyBrowserLoginCoordinator,
  parseEmailFromAgyAuthLog,
  type AgyLoginAuthFn,
  type AgyLoginProbeFn,
} from './agy-browser-login.ts';
export {
  AgyHeadlessLoginCoordinator,
  checkAgyCliLoginStatus,
  runAgyCliLogout,
  type AgyCliLoginStatusFn,
  type AgyCliLogoutFn,
  type AgyHeadlessLoginCoordinatorOptions,
  type AgyHeadlessSpawnFn,
} from './agy-cli-login.ts';
export {
  detectAgyRuntimeModelFallback,
  resolvePreservedAgyModel,
  type ResolvePreservedAgyModelInput,
  type ResolvePreservedAgyModelResult,
} from './agy-model-preservation.ts';
export {
  AntigravityTokenError,
  importAntigravityTokenWithRollback,
  maskSecretToken,
  parseAntigravityImportToken,
  verifyAntigravityTokenViaAcp,
  type VerifyAntigravityTokenFn,
} from './agy-token-import.ts';
export {
  ClaudeConfigImportError,
  parseClaudeEnvOrJsonSnippet,
  resolveLocalClaudeProviderById,
  scanLocalClaudeProviders,
  type ClaudeProviderProbePaths,
} from './claude-provider-import.ts';
export {
  applyAgyDisabledModelIds,
  buildAgyApiProviderCatalogModels,
  buildClaudeCatalogModels,
  buildModelsCatalog,
  buildSyncFallbackCatalog,
  collectClaudeEnvAndSettingsModels,
  dedupeCatalogModels,
  isOrchestratorModel,
  probeAgyCatalogViaAcp,
  probeClaudeCatalogViaCli,
  sortCatalogModels,
  type AgyCatalogProbeResult,
  type ProbeAgyModelsFn,
  type ProbeClaudeModelsFn,
} from './model-catalog.ts';
export {
  createEngineRouteSourceAvailabilityChecker,
  inferHarnessFromPartnerAlias,
  resolveEngineExtraEnvWithProvider,
  resolveHarnessForModel,
  resolveModelOrRouteSelection,
  resolveScopeRuntimeModelAndEnv,
} from './model-harness-router.ts';
export {
  assertClaudeHarnessAvailableForOpen,
  CLAUDE_PROVIDER_DISABLED_CODE,
  CLAUDE_PROVIDER_DISABLED_MESSAGE,
  ClaudeProviderDisabledError,
  isClaudeHarnessEnabledInConfig,
  isExplicitClaudeModelId,
  resolveAvailableHarnessOrThrow,
  type ClaudeAvailabilityCheckable,
} from './claude-availability-guard.ts';
export { EngineService, type EngineServiceOptions } from './engine-service.ts';
