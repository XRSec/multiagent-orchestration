/**
 * Purpose: Frozen wire contracts and Zod request schemas for Track T32 Pillar A Antigravity Gemini API custom providers.
 * Context: Re-exported via ./contracts-engines.ts and ./contracts.ts for daemon HTTP routes, EngineService, and Web UI.
 * Exports/Usage: Export AgyApiProviderStoredProfile, AgyApiProviderProfile, schemas, and response shapes.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ./contracts-engines.ts, and ./contracts-settings.ts.
 */
import { z } from 'zod';
import type { ClaudeProviderModelItem, ModelsCatalogResponse } from './contracts-engines.ts';
import type { SmartRouteRecord } from './contracts-settings.ts';

const AgyApiProviderModelItemSchema = z.object({
  id: z.string().trim().min(1),
  displayName: z.string().optional(),
  nameExplicit: z.boolean().optional(),
  enabled: z.boolean(),
  source: z.enum(['discovered', 'manual', 'slot', 'canonical']).optional(),
});

export interface AgyApiProviderStoredProfile {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly models: readonly ClaudeProviderModelItem[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgyApiProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly maskedApiKey?: string;
  readonly hasApiKey: boolean;
  readonly models: readonly ClaudeProviderModelItem[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgyApiProviderUpsertRequest {
  readonly id?: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly models?: readonly ClaudeProviderModelItem[];
  readonly enabled?: boolean;
}

export const AgyApiProviderUpsertRequestSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(160),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  models: z.array(AgyApiProviderModelItemSchema).optional(),
  enabled: z.boolean().optional(),
});

export interface AgyApiProviderToggleRequest {
  readonly enabled: boolean;
}

export const AgyApiProviderToggleRequestSchema = z.object({
  enabled: z.boolean(),
});

export interface AgyApiFetchModelsRequest {
  readonly providerId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
}

export const AgyApiFetchModelsRequestSchema = z.object({
  providerId: z.string().trim().min(1).optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
});

export interface AgyApiProvidersResponse {
  readonly providers: readonly AgyApiProviderProfile[];
}

export interface AgyApiProviderMutationResult {
  readonly provider?: AgyApiProviderProfile;
  readonly providers: readonly AgyApiProviderProfile[];
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly catalog?: ModelsCatalogResponse;
}

export interface AgyApiFetchModelsResponse {
  readonly models: readonly ClaudeProviderModelItem[];
  readonly source: 'remote';
  readonly fetchedAt: string;
  readonly warning?: string;
}
