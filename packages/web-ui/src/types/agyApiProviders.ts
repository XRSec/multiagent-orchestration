/**
 * Purpose: TypeScript contracts for Track T32 Antigravity Gemini-protocol API providers and store slice state.
 * Context: Mirrors @multiagent/daemon-server /api/engines/antigravity/api-providers endpoints with native Gemini protocol.
 * Exports/Usage: Re-exported by src/types/engines.ts and src/types/index.ts for API client, store, and settings UI.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type { ModelsCatalogSnapshot, SmartRouteRecord } from './engines.ts';
import type { ClaudeProviderModelEntry } from './settings.ts';

export type ClaudeProviderModelItem = ClaudeProviderModelEntry;
export type ModelsCatalogResponse = ModelsCatalogSnapshot;

export interface AgyApiProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly maskedApiKey?: string;
  readonly hasApiKey: boolean;
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgyApiProviderUpsertRequest {
  readonly id?: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly models?: readonly ClaudeProviderModelEntry[];
  readonly enabled?: boolean;
}

export interface AgyApiProvidersSnapshot {
  readonly providers: readonly AgyApiProviderProfile[];
}

export interface AgyApiProviderMutationResult {
  readonly provider?: AgyApiProviderProfile;
  readonly providers: readonly AgyApiProviderProfile[];
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly catalog?: ModelsCatalogSnapshot;
}

export interface AgyApiFetchModelsRequest {
  readonly providerId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
}

export interface AgyApiFetchModelsResponse {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly source: 'remote';
  readonly fetchedAt: string;
  readonly warning?: string;
}

export interface DaemonAgyApiProvidersState {
  agyApiProviders: readonly AgyApiProviderProfile[];
  agyApiProvidersLoading: boolean;
}
