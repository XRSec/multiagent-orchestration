/**
 * Purpose: HTTP REST client method builders for Track T32 Antigravity Gemini API providers and Smart Route dry-run preview.
 * Context: Composed into Phase6DaemonClientMethods so daemonClient.ts stays <= 500 lines.
 * Exports/Usage: Export AgyApiProvidersClientMethods and buildAgyApiProvidersClientMethods.
 * Prerequisites: ../types/index.ts.
 */
import type {
  AgyApiFetchModelsRequest,
  AgyApiFetchModelsResponse,
  AgyApiProviderMutationResult,
  AgyApiProvidersSnapshot,
  AgyApiProviderUpsertRequest,
  SmartRouteDryRunResult,
} from '../types/index.ts';

export interface AgyApiProvidersClientMethods {
  listAgyApiProviders(): Promise<AgyApiProvidersSnapshot>;
  saveAgyApiProvider(input: AgyApiProviderUpsertRequest): Promise<AgyApiProviderMutationResult>;
  toggleAgyApiProvider(id: string, enabled: boolean): Promise<AgyApiProviderMutationResult>;
  deleteAgyApiProvider(id: string): Promise<AgyApiProviderMutationResult>;
  fetchAgyApiProviderModels(input: AgyApiFetchModelsRequest): Promise<AgyApiFetchModelsResponse>;
  dryRunSmartRoute(routeId: string): Promise<SmartRouteDryRunResult>;
}

type GetFn = <T>(path: string) => Promise<T>;
type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

export function buildAgyApiProvidersClientMethods(
  get: GetFn,
  send: SendFn,
): AgyApiProvidersClientMethods {
  return {
    listAgyApiProviders: () =>
      get<AgyApiProvidersSnapshot>('/api/engines/antigravity/api-providers'),
    saveAgyApiProvider: (input) =>
      send<AgyApiProviderMutationResult>('PUT', '/api/engines/antigravity/api-providers', input),
    toggleAgyApiProvider: (id, enabled) =>
      send<AgyApiProviderMutationResult>(
        'POST',
        `/api/engines/antigravity/api-providers/${encodeURIComponent(id)}/toggle`,
        { enabled },
      ),
    deleteAgyApiProvider: (id) =>
      send<AgyApiProviderMutationResult>(
        'DELETE',
        `/api/engines/antigravity/api-providers/${encodeURIComponent(id)}`,
      ),
    fetchAgyApiProviderModels: (input) =>
      send<AgyApiFetchModelsResponse>('POST', '/api/engines/antigravity/api-providers/fetch-models', input),
    dryRunSmartRoute: (routeId) =>
      send<SmartRouteDryRunResult>('POST', `/api/smart-routes/${encodeURIComponent(routeId)}/dry-run`, {}),
  };
}
