/**
 * Purpose: Barrel exports for @multiagent/daemon-server Phase 6A engines, token import, and model catalog modules.
 * Context: Exposes EngineService and pure parsers/resolvers for testing and orchestrator integration.
 * Exports/Usage: Export EngineService, parseAntigravityImportToken, parseClaudeEnvOrJsonSnippet, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export { EngineConfigStore, type ClaudeOverrideConfig, type PersistedEngineConfig } from './engine-store.ts';
export { probeEngineVersion, resolveEngineBinary, type BinaryResolverOptions, type ResolvedBinaryInfo } from './binary-resolver.ts';
export { parseAgyUsageJson, probeAgyUsage, readAgyLocalIdentity, type AgyIdentityPaths, type AgyUsageProbeResult } from './agy-account-usage.ts';
export {
  buildIsolatedAgyExtraEnv,
  clearIsolatedAgyAuthFiles,
  ensureIsolatedAgyDirs,
  readHostAgyCredentialForImport,
  resolveIsolatedAgyAuthPaths,
  writeIsolatedGoogleAccountEmail,
  type HostAgyCredentialCandidate,
  type IsolatedAgyAuthPaths,
} from './agy-isolated-auth.ts';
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
  buildClaudeCatalogModels,
  buildModelsCatalog,
  buildSyncFallbackCatalog,
  collectClaudeEnvAndSettingsModels,
  isOrchestratorModel,
  probeAgyCatalogViaAcp,
  probeClaudeCatalogViaCli,
  sortCatalogModels,
  type AgyCatalogProbeResult,
  type ProbeAgyModelsFn,
  type ProbeClaudeModelsFn,
} from './model-catalog.ts';
export {
  inferHarnessFromPartnerAlias,
  resolveHarnessForModel,
  resolveScopeRuntimeModelAndEnv,
} from './model-harness-router.ts';
export { EngineService, type EngineServiceOptions } from './engine-service.ts';
