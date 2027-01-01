/**
 * Purpose: Frozen Phase 6A/6B contracts for engine runtime status, quota buckets, OAuth/env imports, model catalog, smart routes, and conversation runtime overrides.
 * Context: Mirrors @multiagent/daemon-server /api/engines/*, /api/models/catalog, /api/models/routes, and PATCH /api/conversations/:id/runtime-config endpoints.
 * Exports/Usage: Re-exported from src/types/index.ts for daemonClient, daemonStorePhase6, UnifiedModelSelector, and EnginesSettingsSection.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type { HarnessId } from './index.ts';
import type { AgyAccountPlan, AgyModelWeights, AgyPoolStrategy } from './agyAccounts.ts';

export * from './agyApiProviders.ts';
export * from './agyAccounts.ts';

export const EFFORT_LEVELS = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const PERMISSION_MODES = ['default', 'accept-edits', 'auto', 'bypass'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const CONVERSATION_AGENT_MODES = ['main-agent', 'custom-partner'] as const;
export type ConversationAgentMode = (typeof CONVERSATION_AGENT_MODES)[number];

export type EngineAuthSource = 'default' | 'imported-token' | 'env-override' | 'unauthenticated';

export type QuotaPoolKind = 'gemini' | '3p' | 'other';

export interface EngineQuotaBucket {
  readonly id: string;
  readonly label: string;
  readonly window: string;
  readonly remainingPercent: number | null;
  readonly resetTime: string | null;
  readonly pool?: QuotaPoolKind;
}

export interface EngineQuotaGroup {
  readonly groupName: string;
  readonly pool?: QuotaPoolKind;
  readonly buckets: readonly EngineQuotaBucket[];
}

export interface EngineRuntimeStatus {
  readonly engine: 'agy' | 'claude-code';
  readonly binaryPath: string | null;
  readonly customPath: string | null;
  readonly isCustomPath: boolean;
  readonly installed: boolean;
  readonly version: string | null;
  readonly loggedIn: boolean;
  readonly authSource: EngineAuthSource;
  readonly email: string | null;
  readonly subscriptionTier: string | null;
  readonly endpointUrl?: string | null;
  readonly maskedApiKey?: string | null;
  readonly disabledModelIds?: readonly string[];
  readonly quotaGroups: readonly EngineQuotaGroup[];
  readonly checkedAt: string;
  readonly error?: string;
}

export interface EnginesStatusSnapshot {
  readonly agy: EngineRuntimeStatus;
  readonly claude: EngineRuntimeStatus;
}

export interface UpdateEnginesStatusInput {
  readonly agyCustomPath?: string | null;
  readonly claudeCustomPath?: string | null;
}

export interface AntigravityTokenPreview {
  readonly auth_method: string;
  readonly token_type: string;
  readonly expiry?: string;
  readonly maskedRefreshToken: string;
}

export interface ImportAntigravityTokenResult {
  readonly status: EngineRuntimeStatus;
  readonly wasAutoCompleted: boolean;
  readonly previewToken: AntigravityTokenPreview;
}

export interface ImportLocalAntigravityResult {
  readonly imported: true;
  readonly source: 'gemini-file' | 'cc-switch';
  readonly maskedToken: string;
  readonly email: string | null;
  readonly status: EngineRuntimeStatus;
}

export interface UpdateAgyModelsInput {
  readonly disabledModelIds?: readonly string[];
  readonly modelId?: string;
  readonly enabled?: boolean;
}

export interface UpdateAgyModelsResult {
  readonly disabledModelIds: readonly string[];
  readonly catalog: ModelsCatalogSnapshot;
}

export interface ClaudeLocalProviderSummary {
  readonly id: string;
  readonly source: 'claude-settings' | 'cc-switch';
  readonly name: string;
  readonly baseUrl: string;
  readonly maskedCredential: string;
  readonly model?: string;
}

export interface ImportClaudeConfigInput {
  readonly rawSnippet?: string;
  readonly providerId?: string;
  readonly clear?: boolean;
}

export interface CatalogModelEntry {
  readonly id: string;
  readonly name: string;
  readonly engine: 'agy' | 'claude-code';
  readonly providerId?: string;
  readonly providerName?: string;
  readonly providerKind?: string;
  readonly group?: string;
  readonly description?: string;
  readonly isOrchestrator: boolean;
  readonly effortLevels: readonly EffortLevel[];
  readonly defaultEffort?: EffortLevel;
  readonly supportsUltracode: boolean;
  readonly supportsFastMode?: boolean;
  readonly available: boolean;
  readonly enabled?: boolean;
}

export interface ModelsCatalogSnapshot {
  readonly models: readonly CatalogModelEntry[];
  readonly agyModes: readonly string[];
  readonly fetchedAt: string;
  readonly fromCache: boolean;
}

export interface ConversationRuntimeConfig {
  readonly modelOverride?: string | null;
  readonly effortLevel?: EffortLevel | null;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: PermissionMode | null;
  readonly agentMode?: ConversationAgentMode;
  readonly harness?: 'agy' | 'claude-code';
}

export interface UpdateConversationRuntimeConfigInput {
  readonly modelOverride?: string | null;
  readonly effortLevel?: EffortLevel | null;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: PermissionMode | null;
  readonly agentMode?: ConversationAgentMode;
  readonly harness?: 'agy' | 'claude-code';
}

export interface ResetAntigravityAuthResult {
  readonly agy?: EngineRuntimeStatus;
  readonly claude?: EngineRuntimeStatus;
  readonly status?: EngineRuntimeStatus;
}

function pickRuntimeValue<T>(primary: T | undefined, fallback: T | undefined, defaultValue: T): T {
  if (primary !== undefined) return primary;
  if (fallback !== undefined) return fallback;
  return defaultValue;
}

export function readConversationRuntime(conv: {
  readonly runtimeConfig?: ConversationRuntimeConfig | null;
  readonly modelOverride?: string | null;
  readonly effortLevel?: EffortLevel | null;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: PermissionMode | null;
  readonly agentMode?: ConversationAgentMode;
}): {
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel | null;
  readonly ultracode: boolean;
  readonly fastMode: boolean;
  readonly permissionMode: PermissionMode | null;
  readonly agentMode?: ConversationAgentMode;
  readonly harness?: 'agy' | 'claude-code';
} {
  const rc = conv.runtimeConfig;
  const agentMode = pickRuntimeValue(rc?.agentMode, conv.agentMode, undefined);
  return {
    modelOverride: pickRuntimeValue(rc?.modelOverride, conv.modelOverride, null),
    effortLevel: pickRuntimeValue(rc?.effortLevel, conv.effortLevel, null),
    ultracode: Boolean(pickRuntimeValue(rc?.ultracode, conv.ultracode, false)),
    fastMode: Boolean(pickRuntimeValue(rc?.fastMode, conv.fastMode, false)),
    permissionMode: pickRuntimeValue(rc?.permissionMode, conv.permissionMode, null),
    ...(agentMode !== undefined ? { agentMode } : {}),
    ...(rc?.harness !== undefined ? { harness: rc.harness } : {}),
  };
}

export interface UpdateConversationMetadataInput {
  readonly title?: string;
  readonly archived?: boolean;
  readonly trashed?: boolean;
}

export interface PurgeTrashResult {
  readonly purgedIds: readonly string[];
  readonly purgedCount: number;
}

export function createEmptyEngineStatus(engine: 'agy' | 'claude-code'): EngineRuntimeStatus {
  return {
    engine,
    binaryPath: null,
    customPath: null,
    isCustomPath: false,
    installed: false,
    version: null,
    loggedIn: false,
    authSource: 'unauthenticated',
    email: null,
    subscriptionTier: null,
    quotaGroups: [],
    checkedAt: '',
  };
}

export function createDefaultEnginesStatus(): EnginesStatusSnapshot {
  return {
    agy: createEmptyEngineStatus('agy'),
    claude: createEmptyEngineStatus('claude-code'),
  };
}

export function createDefaultModelsCatalog(): ModelsCatalogSnapshot {
  return {
    models: [],
    agyModes: [],
    fetchedAt: '',
    fromCache: true,
  };
}

export const SMART_ROUTE_PREFIX = 'route:';

export type SmartRouteStrategy = 'auto' | 'ordered';
export const SMART_ROUTE_PRIORITY_PRESETS = ['speed', 'balanced', 'quality'] as const;
export type SmartRoutePriorityPreset = (typeof SMART_ROUTE_PRIORITY_PRESETS)[number];
export type SmartRouteSourceTier = 'primary' | 'secondary' | 'fallback';

export interface SmartRouteSource {
  engine: HarnessId;
  providerId?: string;
  providerName?: string;
  modelId: string;
  label?: string;
  effortLevel?: EffortLevel;
  tier?: SmartRouteSourceTier;
  weight?: number;
}

export interface SmartRouteRecord {
  id: string;
  name: string;
  description?: string;
  strategy: SmartRouteStrategy;
  priorityPreset?: SmartRoutePriorityPreset;
  sources: SmartRouteSource[];
  updatedAt: string;
}

export interface UpsertSmartRouteInput {
  id?: string;
  name: string;
  description?: string;
  strategy?: SmartRouteStrategy;
  priorityPreset?: SmartRoutePriorityPreset;
  sources: SmartRouteSource[];
}

export interface SmartRouteDryRunAccountSummary {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly remainingPercent?: number | null;
}

export interface SmartRouteDryRunSkippedSource {
  readonly sourceKey: string;
  readonly engine: HarnessId;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly tier: SmartRouteSourceTier;
  readonly reason: string;
}

export interface SmartRouteDryRunResult {
  readonly routeId: string;
  readonly strategy: SmartRouteStrategy;
  readonly priorityPreset?: SmartRoutePriorityPreset;
  readonly selectedSource: SmartRouteSource | null;
  readonly selectedTier?: SmartRouteSourceTier;
  readonly selectedAccount?: SmartRouteDryRunAccountSummary;
  readonly skippedSources: readonly SmartRouteDryRunSkippedSource[];
  readonly selectionReason?: string;
  readonly explanation: string;
}

export function extractSmartRouteId(modelId: string | null | undefined): string | null {
  if (typeof modelId !== 'string' || !modelId.startsWith(SMART_ROUTE_PREFIX)) return null;
  const id = modelId.slice(SMART_ROUTE_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

export function isSmartRouteModelId(modelId: string | null | undefined): boolean {
  return extractSmartRouteId(modelId) !== null;
}

export const AGY_REAUTH_KINDS = [
  'invalid_rapt',
  'invalid_grant',
  'adc_missing',
  'token_expired',
  'auth_rejected',
] as const;

export type AgyReauthKind = (typeof AGY_REAUTH_KINDS)[number];

export interface AgyAuthErrorDiagnostics {
  readonly code: string;
  readonly rpcCode?: number;
  readonly reason: string;
  readonly requiresReauth: boolean;
  readonly reauthKind: AgyReauthKind;
  readonly message: string;
  readonly verificationUrl?: string;
}

export interface AgyModelFallbackNotice {
  readonly requestedModelId: string;
  readonly resolvedModelId: string;
  readonly reason?: string;
}

export type AgyAccountStatus = 'ready' | 'cooldown' | 'verification-required' | 'paused' | 'logged-out';

export interface AntigravityAccountSummary {
  id: string;
  label: string;
  email: string | null;
  fingerprint: string;
  subscriptionTier: string | null;
  readonly plan?: AgyAccountPlan;
  readonly modelWeights?: AgyModelWeights;
  paused: boolean;
  loggedOut?: boolean;
  weight: number;
  concurrencyLimit: number | null;
  activeLeases: number;
  status: AgyAccountStatus;
  verificationRequired: boolean;
  verificationUrl: string | null;
  quotaGroups: EngineQuotaGroup[];
  quotaUpdatedAt: string | null;
  cooldownUntil: string | null;
  lastError: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AntigravityBrowserLoginStatus {
  running: boolean;
  startedAt: string | null;
  stage: string | null;
  lastError: string | null;
}

export interface AntigravityHeadlessLoginStatus {
  running: boolean;
  sessionId: string | null;
  authUrl: string | null;
  startedAt: string | null;
  stage: 'starting' | 'awaiting-code' | 'exchanging' | 'verifying' | null;
  lastError: string | null;
}

export interface AntigravityAccountsSnapshot {
  strategy: AgyPoolStrategy;
  defaultAccountId: string | null;
  accounts: AntigravityAccountSummary[];
  browserLogin: AntigravityBrowserLoginStatus;
  headlessLogin?: AntigravityHeadlessLoginStatus;
}

export interface AgyHeadlessLoginStartResult {
  sessionId: string;
  authUrl: string;
  status: AntigravityHeadlessLoginStatus;
  snapshot: AntigravityAccountsSnapshot;
}

export interface AgyHeadlessLoginCompleteResult {
  account: AntigravityAccountSummary;
  action: 'created' | 'updated';
  snapshot: AntigravityAccountsSnapshot;
}

export interface AgyCancelHeadlessLoginResult {
  cancelled: boolean;
  snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountLogoutResult {
  accountId: string;
  loggedOut: true;
  retiredSessions: number;
  snapshot: AntigravityAccountsSnapshot;
}

export interface ImportAgyAccountItemResult {
  ok: boolean;
  account?: AntigravityAccountSummary;
  action?: 'created' | 'updated';
  email?: string | null;
  source?: string;
  error?: string;
}

export interface ImportAgyBatchResult {
  importedCount: number;
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  results: ImportAgyAccountItemResult[];
  snapshot: AntigravityAccountsSnapshot;
}

export interface UpdateAgyAccountInput {
  label?: string;
  paused?: boolean;
  weight?: number;
  concurrencyLimit?: number | null;
  setDefault?: boolean;
  readonly plan?: AgyAccountPlan;
  readonly modelWeights?: AgyModelWeights;
}

export interface AgyBrowserLoginResult {
  account: AntigravityAccountSummary;
  action: 'created' | 'updated';
  snapshot: AntigravityAccountsSnapshot;
}

export interface AgyCancelBrowserLoginResult {
  cancelled: boolean;
  snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountMutationResult {
  readonly ok?: boolean;
  readonly account?: AntigravityAccountSummary;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountDeleteResult {
  deletedId: string;
  snapshot: AntigravityAccountsSnapshot;
}
