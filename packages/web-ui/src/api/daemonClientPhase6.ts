/**
 * Purpose: Phase 6A/6B HTTP REST client method builders for engine status, OAuth/env imports, model catalog, conversation archive/delete, and runtime overrides.
 * Context: Split out so daemonClient.ts stays <= 380 lines while ConnectedDaemonClient exposes all typed Phase 6 endpoints.
 * Exports/Usage: Import Phase6DaemonClientMethods, Phase6OptionalClientMethods, and buildPhase6Methods.
 * Prerequisites: ../types/index.ts.
 */
import type {
  ClaudeLocalProviderSummary,
  ClaudeProviderProfile,
  ClaudeProvidersSnapshot,
  ConversationRecord,
  DeleteConversationResult,
  EngineRuntimeStatus,
  EnginesStatusSnapshot,
  FetchClaudeProviderModelsInput,
  FetchClaudeProviderModelsResult,
  ImportAntigravityTokenResult,
  ImportClaudeConfigInput,
  ImportLocalAntigravityResult,
  ModelsCatalogSnapshot,
  PurgeTrashResult,
  ResetAntigravityAuthResult,
  SmartRouteRecord,
  UpdateAgyModelsInput,
  UpdateAgyModelsResult,
  TopicThreadRecord,
  UpdateConversationMetadataInput,
  UpdateConversationRuntimeConfigInput,
  UpdateEnginesStatusInput,
  UpsertSmartRouteInput,
} from '../types/index.ts';
import { buildAgyAccountsClientMethods, type AgyAccountsClientMethods } from './agyAccountsClient.ts';
import {
  buildAgyApiProvidersClientMethods,
  type AgyApiProvidersClientMethods,
} from './agyApiProvidersClient.ts';

export interface DeleteClaudeProviderSnapshot extends ClaudeProvidersSnapshot {
  readonly deletedId?: string;
  readonly prunedRouteSourcesCount?: number;
  readonly smartRoutes?: SmartRouteRecord[];
}

export interface UpdateConversationPatch extends UpdateConversationMetadataInput {
  readonly cwd?: string;
  readonly meta?: Record<string, unknown>;
}

export interface Phase6OptionalClientMethods
  extends Partial<AgyAccountsClientMethods>, Partial<AgyApiProvidersClientMethods> {
  getEnginesStatus?(refresh?: boolean): Promise<EnginesStatusSnapshot>;
  updateEnginesStatus?(input: UpdateEnginesStatusInput): Promise<EnginesStatusSnapshot>;
  importAntigravityToken?(rawToken: string): Promise<ImportAntigravityTokenResult>;
  importAntigravityLocalAuth?(input?: { readonly skipLiveVerify?: boolean }): Promise<ImportLocalAntigravityResult>;
  resetAntigravityAuth?(): Promise<ResetAntigravityAuthResult>;
  updateAntigravityModels?(input: UpdateAgyModelsInput): Promise<UpdateAgyModelsResult>;
  listClaudeLocalProviders?(): Promise<ClaudeLocalProviderSummary[]>;
  importClaudeConfig?(input: ImportClaudeConfigInput): Promise<{ status: EngineRuntimeStatus }>;
  listClaudeProviders?(): Promise<ClaudeProvidersSnapshot>;
  saveClaudeProvider?(profile: ClaudeProviderProfile): Promise<ClaudeProvidersSnapshot>;
  activateClaudeProvider?(providerId: string): Promise<ClaudeProvidersSnapshot>;
  deleteClaudeProvider?(providerId: string): Promise<DeleteClaudeProviderSnapshot>;
  fetchClaudeProviderModels?(input: FetchClaudeProviderModelsInput): Promise<FetchClaudeProviderModelsResult>;
  getModelsCatalog?(refresh?: boolean): Promise<ModelsCatalogSnapshot>;
  listSmartRoutes?(): Promise<SmartRouteRecord[]>;
  upsertSmartRoute?(input: UpsertSmartRouteInput): Promise<{ route: SmartRouteRecord; routes: SmartRouteRecord[] }>;
  deleteSmartRoute?(id: string): Promise<{ deleted: boolean; routes: SmartRouteRecord[] }>;
  updateThreadRuntimeConfig?(conversationId: string, threadId: string, patch: UpdateConversationRuntimeConfigInput): Promise<TopicThreadRecord>;
  updateConversationRuntimeConfig?(
    conversationId: string,
    patch: UpdateConversationRuntimeConfigInput,
  ): Promise<ConversationRecord>;
  updateConversation?(
    conversationId: string,
    patch: UpdateConversationPatch,
  ): Promise<ConversationRecord>;
  deleteConversation?(
    conversationId: string,
    options?: { permanent?: boolean },
  ): Promise<DeleteConversationResult>;
  emptyConversationTrash?(): Promise<PurgeTrashResult>;
}

export interface Phase6DaemonClientMethods
  extends AgyAccountsClientMethods, AgyApiProvidersClientMethods {
  getEnginesStatus(refresh?: boolean): Promise<EnginesStatusSnapshot>;
  updateEnginesStatus(input: UpdateEnginesStatusInput): Promise<EnginesStatusSnapshot>;
  importAntigravityToken(rawToken: string): Promise<ImportAntigravityTokenResult>;
  importAntigravityLocalAuth(input?: { readonly skipLiveVerify?: boolean }): Promise<ImportLocalAntigravityResult>;
  resetAntigravityAuth(): Promise<ResetAntigravityAuthResult>;
  updateAntigravityModels(input: UpdateAgyModelsInput): Promise<UpdateAgyModelsResult>;
  listClaudeLocalProviders(): Promise<ClaudeLocalProviderSummary[]>;
  importClaudeConfig(input: ImportClaudeConfigInput): Promise<{ status: EngineRuntimeStatus }>;
  listClaudeProviders(): Promise<ClaudeProvidersSnapshot>;
  saveClaudeProvider(profile: ClaudeProviderProfile): Promise<ClaudeProvidersSnapshot>;
  activateClaudeProvider(providerId: string): Promise<ClaudeProvidersSnapshot>;
  deleteClaudeProvider(providerId: string): Promise<DeleteClaudeProviderSnapshot>;
  fetchClaudeProviderModels(input: FetchClaudeProviderModelsInput): Promise<FetchClaudeProviderModelsResult>;
  getModelsCatalog(refresh?: boolean): Promise<ModelsCatalogSnapshot>;
  listSmartRoutes(): Promise<SmartRouteRecord[]>;
  upsertSmartRoute(input: UpsertSmartRouteInput): Promise<{ route: SmartRouteRecord; routes: SmartRouteRecord[] }>;
  deleteSmartRoute(id: string): Promise<{ deleted: boolean; routes: SmartRouteRecord[] }>;
  updateThreadRuntimeConfig(conversationId: string, threadId: string, patch: UpdateConversationRuntimeConfigInput): Promise<TopicThreadRecord>;
  updateConversationRuntimeConfig(
    conversationId: string,
    patch: UpdateConversationRuntimeConfigInput,
  ): Promise<ConversationRecord>;
  updateConversation(
    conversationId: string,
    patch: UpdateConversationPatch,
  ): Promise<ConversationRecord>;
  deleteConversation(
    conversationId: string,
    options?: { permanent?: boolean },
  ): Promise<DeleteConversationResult>;
  emptyConversationTrash(): Promise<PurgeTrashResult>;
}

type GetFn = <T>(path: string) => Promise<T>;
type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

type ClaudeProviderClientMethods = Pick<
  Phase6DaemonClientMethods,
  | 'listClaudeLocalProviders'
  | 'importClaudeConfig'
  | 'listClaudeProviders'
  | 'saveClaudeProvider'
  | 'activateClaudeProvider'
  | 'deleteClaudeProvider'
  | 'fetchClaudeProviderModels'
>;

function buildClaudeProviderClientMethods(get: GetFn, send: SendFn): ClaudeProviderClientMethods {
  return {
    listClaudeLocalProviders: () =>
      get<ClaudeLocalProviderSummary[]>('/api/engines/claude/local-providers'),
    importClaudeConfig: (input) =>
      send<{ status: EngineRuntimeStatus }>('POST', '/api/engines/claude/import-config', input),
    listClaudeProviders: () =>
      get<ClaudeProvidersSnapshot>('/api/engines/claude/providers'),
    saveClaudeProvider: (profile) =>
      send<ClaudeProvidersSnapshot>('PUT', '/api/engines/claude/providers', profile),
    activateClaudeProvider: (providerId) =>
      send<ClaudeProvidersSnapshot>(
        'POST',
        `/api/engines/claude/providers/${encodeURIComponent(providerId)}/activate`,
        {},
      ),
    deleteClaudeProvider: (providerId) =>
      send<DeleteClaudeProviderSnapshot>(
        'DELETE',
        `/api/engines/claude/providers/${encodeURIComponent(providerId)}`,
      ),
    fetchClaudeProviderModels: (input) =>
      send<FetchClaudeProviderModelsResult>('POST', '/api/engines/claude/fetch-models', input),
  };
}

function isNotFoundError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'status' in err && (err as { status?: unknown }).status === 404;
}

function buildSmartRouteMethods(get: GetFn, send: SendFn): Pick<
  Phase6DaemonClientMethods,
  'listSmartRoutes' | 'upsertSmartRoute' | 'deleteSmartRoute'
> {
  return {
    async listSmartRoutes() {
      try {
        const res = await get<{ routes?: SmartRouteRecord[] }>('/api/models/routes');
        return Array.isArray(res?.routes) ? res.routes : [];
      } catch (err) {
        if (isNotFoundError(err)) return [];
        throw err;
      }
    },
    upsertSmartRoute: (input) =>
      send<{ route: SmartRouteRecord; routes: SmartRouteRecord[] }>('PUT', '/api/models/routes', input),
    deleteSmartRoute: (id) =>
      send<{ deleted: boolean; routes: SmartRouteRecord[] }>('DELETE', `/api/models/routes/${encodeURIComponent(id)}`),
  };
}

export function buildPhase6Methods(get: GetFn, send: SendFn): Phase6DaemonClientMethods {
  return {
    getEnginesStatus: (refresh) =>
      get<EnginesStatusSnapshot>(`/api/engines/status${refresh ? '?refresh=true' : ''}`),
    updateEnginesStatus: (input) => send<EnginesStatusSnapshot>('PUT', '/api/engines/status', input),
    importAntigravityToken: (rawToken) =>
      send<ImportAntigravityTokenResult>('POST', '/api/engines/antigravity/import-token', { rawToken }),
    importAntigravityLocalAuth: (input) =>
      send<ImportLocalAntigravityResult>('POST', '/api/engines/antigravity/import-local', input ?? {}),
    resetAntigravityAuth: () =>
      send<ResetAntigravityAuthResult>('POST', '/api/engines/antigravity/reset-auth', {}),
    updateAntigravityModels: (input) =>
      send<UpdateAgyModelsResult>('PUT', '/api/engines/antigravity/models', input),
    ...buildAgyAccountsClientMethods(get, send),
    ...buildAgyApiProvidersClientMethods(get, send),
    ...buildClaudeProviderClientMethods(get, send),
    getModelsCatalog: (refresh) =>
      get<ModelsCatalogSnapshot>(`/api/models/catalog${refresh ? '?refresh=true' : ''}`),
    ...buildSmartRouteMethods(get, send),
    updateThreadRuntimeConfig: (conversationId, threadId, patch) => send<TopicThreadRecord>(
      'PATCH', `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(threadId)}/runtime-config`, patch,
    ),
    updateConversationRuntimeConfig: (conversationId, patch) =>
      send<ConversationRecord>(
        'PATCH',
        `/api/conversations/${encodeURIComponent(conversationId)}/runtime`,
        patch,
      ),
    updateConversation: (conversationId, patch) =>
      send<ConversationRecord>(
        'PATCH',
        `/api/conversations/${encodeURIComponent(conversationId)}`,
        patch,
      ),
    deleteConversation: (conversationId, options) =>
      send<DeleteConversationResult>(
        'DELETE',
        `/api/conversations/${encodeURIComponent(conversationId)}${options?.permanent ? '?permanent=true' : ''}`,
      ),
    emptyConversationTrash: () => send<PurgeTrashResult>('DELETE', '/api/conversations/trash'),
  };
}
