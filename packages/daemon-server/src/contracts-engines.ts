/**
 * Purpose: Frozen Phase 6A & 6B wire contracts for Engine Status, Token/Config Import, Model Catalog, and Runtime Config.
 * Context: Re-exported by ./contracts.ts for @multiagent/daemon-server HTTP routes and Web UI alignment.
 * Exports/Usage: Import schemas and interfaces via '@multiagent/daemon-server/contracts' or './contracts-engines.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema,
  HarnessIdSchema,
  SessionAgentModeSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type HarnessId,
  type SessionAgentMode,
  type SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';

// ---------------------------------------------------------------------------
// Engine Status & Quota Contracts
// ---------------------------------------------------------------------------

export type QuotaPoolKind = 'gemini' | '3p' | 'other';

export interface QuotaBucketStatus {
  readonly id: string;
  readonly label: string;
  readonly window: '5h' | 'weekly' | string;
  readonly remainingPercent: number | null;
  readonly resetTime: string | null;
  readonly pool?: QuotaPoolKind;
}

export interface QuotaGroupStatus {
  readonly groupName: string;
  readonly pool?: QuotaPoolKind;
  readonly buckets: readonly QuotaBucketStatus[];
}

export interface EngineRuntimeStatus {
  readonly engine: 'agy' | 'claude-code';
  readonly binaryPath: string | null;
  readonly customPath: string | null;
  readonly isCustomPath: boolean;
  readonly installed: boolean;
  readonly version: string | null;
  readonly loggedIn: boolean;
  readonly identityUnconfirmed?: boolean;
  readonly authSource: 'default' | 'imported-token' | 'env-override' | 'unauthenticated';
  readonly email: string | null;
  readonly subscriptionTier: string | null;
  readonly endpointUrl?: string | null;
  readonly maskedApiKey?: string | null;
  readonly quotaGroups: readonly QuotaGroupStatus[];
  readonly quotaStale?: boolean;
  readonly quotaError?: string;
  readonly quotaUpdatedAt?: string;
  readonly disabledModelIds?: readonly string[];
  readonly checkedAt: string;
  readonly error?: string;
}

export interface EnginesStatusSnapshot {
  readonly agy: EngineRuntimeStatus;
  readonly claude: EngineRuntimeStatus;
}

export interface UpdateEnginePathsInput {
  readonly agyCustomPath?: string | null;
  readonly claudeCustomPath?: string | null;
}

export const UpdateEnginePathsInputSchema = z.object({
  agyCustomPath: z.string().nullable().optional(),
  claudeCustomPath: z.string().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Antigravity Token Import Contracts
// ---------------------------------------------------------------------------

export interface StoredAntigravityToken {
  readonly auth_method: string;
  readonly id_token_email?: string;
  readonly token: {
    readonly access_token: string;
    readonly token_type: string;
    readonly refresh_token: string;
    readonly expiry?: string;
  };
}

export interface ParsedAntigravityImportToken {
  readonly normalized: StoredAntigravityToken;
  readonly wasAutoCompleted: boolean;
}

export interface ImportAntigravityTokenInput {
  readonly rawToken: string;
  readonly skipLiveVerify?: boolean;
}

export const ImportAntigravityTokenInputSchema = z.object({
  rawToken: z.string().min(1),
  skipLiveVerify: z.boolean().optional(),
});

export interface ImportAntigravityTokenResult {
  readonly status: EngineRuntimeStatus;
  readonly wasAutoCompleted: boolean;
  readonly previewToken: {
    readonly auth_method: string;
    readonly token_type: string;
    readonly expiry: string;
    readonly maskedRefreshToken: string;
  };
}

export interface ImportLocalAntigravityTokenInput {
  readonly skipLiveVerify?: boolean;
}

export const ImportLocalAntigravityTokenInputSchema = z.object({
  skipLiveVerify: z.boolean().optional(),
});

export interface ImportLocalAntigravityTokenResult {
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

export const UpdateAgyModelsInputSchema = z
  .object({
    disabledModelIds: z.array(z.string().trim().min(1)).optional(),
    modelId: z.string().trim().min(1).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.disabledModelIds !== undefined ||
      (typeof d.modelId === 'string' && d.modelId.length > 0 && typeof d.enabled === 'boolean'),
    { message: 'Provide disabledModelIds or both modelId and enabled.' },
  );

export interface UpdateAgyModelsResult {
  readonly disabledModelIds: readonly string[];
  readonly catalog: ModelsCatalogResponse;
}

// ---------------------------------------------------------------------------
// Claude Provider & Env Snippet Import Contracts
// ---------------------------------------------------------------------------

export const CLAUDE_PROVIDER_KINDS = [
  'anthropic-official',
  'anthropic-compatible',
  'new-api',
  'sub2api',
  'custom',
] as const;
export type ClaudeProviderKind = (typeof CLAUDE_PROVIDER_KINDS)[number];
export const ClaudeProviderKindSchema = z.enum(CLAUDE_PROVIDER_KINDS);

export type ClaudeProviderSource = 'manual' | 'snippet' | 'local-provider' | 'claude-settings' | 'cc-switch';

export interface ClaudeModelSlotMap {
  readonly defaultModel?: string;
  readonly defaultName?: string;
  readonly fableModel?: string;
  readonly fableName?: string;
  readonly opusModel?: string;
  readonly opusName?: string;
  readonly sonnetModel?: string;
  readonly sonnetName?: string;
  readonly haikuModel?: string;
  readonly haikuName?: string;
  readonly subagentModel?: string;
  readonly subagentName?: string;
  readonly maxContextTokens?: string;
}

export const ClaudeModelSlotMapSchema = z.object({
  defaultModel: z.string().optional(),
  defaultName: z.string().optional(),
  fableModel: z.string().optional(),
  fableName: z.string().optional(),
  opusModel: z.string().optional(),
  opusName: z.string().optional(),
  sonnetModel: z.string().optional(),
  sonnetName: z.string().optional(),
  haikuModel: z.string().optional(),
  haikuName: z.string().optional(),
  subagentModel: z.string().optional(),
  subagentName: z.string().optional(),
  maxContextTokens: z
    .union([z.string(), z.number().finite().nonnegative()])
    .transform((v) => (typeof v === 'number' ? String(Math.round(v)) : v))
    .optional(),
});

export interface ClaudeProviderModelItem {
  readonly contextWindow?: number;
  readonly maxContextTokens?: number | string;
  readonly id: string;
  readonly displayName?: string;
  readonly nameExplicit?: boolean;
  readonly enabled: boolean;
  readonly source?: 'discovered' | 'manual' | 'slot' | 'canonical';
}

export const ClaudeProviderModelItemSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  maxContextTokens: z.union([z.string(), z.number().int().positive()]).optional(),
  id: z.string().trim().min(1),
  displayName: z.string().optional(),
  nameExplicit: z.boolean().optional(),
  enabled: z.boolean(),
  source: z.enum(['discovered', 'manual', 'slot', 'canonical']).optional(),
});

export interface ClaudeProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly providerKind: ClaudeProviderKind;
  readonly source: ClaudeProviderSource;
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly maskedCredential?: string | null;
  readonly hasCredential?: boolean;
  readonly isActive?: boolean;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly modelSlots?: ClaudeModelSlotMap;
  readonly models?: readonly ClaudeProviderModelItem[];
  readonly websiteUrl?: string;
  readonly category?: string;
  readonly updatedAt: string;
}

export interface ParsedClaudeEnvConfig {
  readonly baseUrl: string | null;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly maskedCredential: string | null;
  readonly model?: string;
  readonly customHeaders: Readonly<Record<string, string>>;
  readonly wasAutoCompleted: boolean;
  readonly providerKind?: ClaudeProviderKind;
  readonly modelSlots?: ClaudeModelSlotMap;
  readonly isCurrent?: boolean;
  readonly websiteUrl?: string;
  readonly category?: string;
}

export interface LocalClaudeProviderSummary {
  readonly id: string;
  readonly source: 'claude-settings' | 'cc-switch';
  readonly name: string;
  readonly baseUrl: string | null;
  readonly maskedCredential: string | null;
  readonly model?: string;
  readonly providerKind?: ClaudeProviderKind;
  readonly modelSlots?: ClaudeModelSlotMap;
  readonly isCurrent?: boolean;
  readonly websiteUrl?: string;
  readonly category?: string;
}

export interface ImportClaudeConfigInput {
  readonly rawSnippet?: string;
  readonly providerId?: string;
  readonly clear?: boolean;
}

export const ImportClaudeConfigInputSchema = z.object({
  rawSnippet: z.string().optional(),
  providerId: z.string().trim().min(1).optional(),
  clear: z.boolean().optional(),
});

export interface ImportClaudeConfigResult {
  readonly status: EngineRuntimeStatus;
  readonly wasAutoCompleted: boolean;
  readonly appliedSource: 'snippet' | 'local-provider' | 'cleared';
  readonly baseUrl: string | null;
  readonly maskedCredential: string | null;
  readonly model?: string;
}

export interface EngineConfigUpdateRequest {
  readonly agyCustomPath?: string | null;
  readonly claudeCustomPath?: string | null;
  readonly activeClaudeProviderId?: string | null;
}

export interface ClaudeProviderUpsertRequest {
  readonly id?: string;
  readonly name: string;
  readonly providerKind?: ClaudeProviderKind;
  readonly source?: ClaudeProviderSource;
  readonly baseUrl?: string | null;
  readonly authToken?: string | null;
  readonly apiKey?: string | null;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly modelSlots?: ClaudeModelSlotMap;
  readonly models?: readonly ClaudeProviderModelItem[];
  readonly websiteUrl?: string | null;
  readonly category?: string | null;
  readonly activate?: boolean;
}

export const ClaudeProviderUpsertRequestSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(160),
  providerKind: ClaudeProviderKindSchema.optional(),
  source: z.enum(['manual', 'snippet', 'local-provider', 'claude-settings', 'cc-switch']).optional(),
  baseUrl: z.string().nullable().optional(),
  authToken: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  customHeaders: z.record(z.string(), z.string()).optional(),
  modelSlots: ClaudeModelSlotMapSchema.optional(),
  models: z.array(ClaudeProviderModelItemSchema).optional(),
  websiteUrl: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  activate: z.boolean().optional(),
});

export interface ClaudeProvidersResponse {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
}

export interface ClaudeProviderMutationResult extends ClaudeProvidersResponse {
  readonly provider: ClaudeProviderProfile;
  readonly status: EngineRuntimeStatus;
}

export interface ClaudeFetchModelsRequest {
  readonly providerId?: string;
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly providerKind?: ClaudeProviderKind;
}

export const ClaudeFetchModelsRequestSchema = z.object({
  providerId: z.string().trim().min(1).optional(),
  baseUrl: z.string().optional(),
  authToken: z.string().optional(),
  apiKey: z.string().optional(),
  customHeaders: z.record(z.string(), z.string()).optional(),
  providerKind: ClaudeProviderKindSchema.optional(),
});

export interface ClaudeFetchModelsResponse {
  readonly models: readonly ClaudeProviderModelItem[];
  readonly source: 'v1-models';
  readonly endpointUrl: string;
  readonly fetchedAt: string;
}

// ---------------------------------------------------------------------------
// Model Catalog & Conversation Runtime Config Contracts
// ---------------------------------------------------------------------------

export interface CatalogModelEntry {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly maxContextTokens?: number | string;
  readonly id: string;
  readonly name: string;
  readonly engine: 'agy' | 'claude-code';
  readonly group?: string;
  readonly description?: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly providerKind?: ClaudeProviderKind;
  readonly isOrchestrator: boolean;
  readonly effortLevels: readonly EffortLevel[];
  readonly defaultEffort?: EffortLevel;
  readonly supportsUltracode: boolean;
  readonly supportsFastMode?: boolean;
  readonly available: boolean;
  readonly enabled?: boolean;
}

export interface ModelsCatalogResponse {
  readonly models: readonly CatalogModelEntry[];
  readonly agyModes: readonly string[];
  readonly fetchedAt: string;
  readonly fromCache: boolean;
}

export interface ConversationRuntimeConfig {
  readonly agentMode?: SessionAgentMode;
  readonly harness?: HarnessId;
  readonly modelOverride?: string;
  readonly effortLevel?: EffortLevel;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: SessionPermissionMode;
  readonly updatedAt?: string;
}

export interface UpdateConversationRuntimeConfigInput {
  readonly agentMode?: SessionAgentMode;
  readonly harness?: HarnessId;
  readonly modelOverride?: string | null;
  readonly effortLevel?: EffortLevel | null;
  readonly ultracode?: boolean | null;
  readonly fastMode?: boolean | null;
  readonly permissionMode?: SessionPermissionMode | null;
}

export const UpdateConversationRuntimeConfigInputSchema = z.object({
  agentMode: SessionAgentModeSchema.optional(),
  harness: HarnessIdSchema.optional(),
  modelOverride: z.string().nullable().optional(),
  effortLevel: EffortLevelSchema.nullable().optional(),
  ultracode: z.boolean().nullable().optional(),
  fastMode: z.boolean().nullable().optional(),
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
});

export interface UpdateConversationInput {
  readonly title?: string;
  readonly archived?: boolean;
  readonly trashed?: boolean;
}

export const UpdateConversationInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
  trashed: z.boolean().optional(),
});

export interface EmptyTrashResult {
  readonly purgedIds: string[];
  readonly purgedCount: number;
}

export * from './contracts-agy-accounts.ts';
export * from './contracts-agy-providers.ts';
