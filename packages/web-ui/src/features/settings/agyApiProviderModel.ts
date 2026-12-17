/**
 * Purpose: Pure DOM-free state, validation, and model-list helpers for Antigravity Gemini-protocol API providers.
 * Context: Powers AgyApiProviderEditor and AgyApiProviderDetailPane with native Gemini protocol (no protocol proxy).
 * Exports/Usage: Export AgyApiProviderDraft and pure helper functions from './agyApiProviderModel.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./claudeProviderModel.ts, ./tokenAutocomplete.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  AgyApiFetchModelsRequest,
  AgyApiProviderProfile,
  AgyApiProviderUpsertRequest,
  ClaudeProviderModelEntry,
} from '../../types/index.ts';
import {
  addManualClaudeModel,
  countEnabledClaudeModels,
  filterClaudeProviderModels,
  mergeFetchedClaudeModels,
  setFilteredClaudeModelsEnabled,
  toggleClaudeModelEnabled,
} from './claudeProviderModel.ts';
import { stripWrappingQuotes } from './tokenAutocomplete.ts';
import { serializeProviderModels } from './modelDisplayName.ts';

export interface AgyApiProviderDraft {
  readonly id?: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly hasApiKey: boolean;
  readonly maskedApiKey: string;
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly enabled: boolean;
}

export function createEmptyAgyApiDraft(): AgyApiProviderDraft {
  return {
    name: '',
    baseUrl: '',
    apiKey: '',
    hasApiKey: false,
    maskedApiKey: '',
    models: [],
    enabled: true,
  };
}

export function draftFromAgyApiProfile(profile: AgyApiProviderProfile): AgyApiProviderDraft {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl ?? '',
    apiKey: '',
    hasApiKey: profile.hasApiKey,
    maskedApiKey: profile.maskedApiKey ?? '',
    models: (profile.models ?? []).map((m) => ({ ...m })),
    enabled: profile.enabled,
  };
}

export function normalizeAgyApiBaseUrl(rawUrl: string): string {
  const clean = stripWrappingQuotes(rawUrl).replace(/\/+$/, '');
  if (!clean) return '';
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(clean)) return clean;
  const isLoopback = /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(clean);
  return `${isLoopback ? 'http' : 'https'}://${clean}`;
}

export function validateAgyApiDraft(draft: AgyApiProviderDraft): string | null {
  if (!draft.name.trim()) return i18n.t('providers:common.validation.providerNameRequired');
  const normalizedUrl = normalizeAgyApiBaseUrl(draft.baseUrl);
  if (normalizedUrl) {
    try {
      const parsed = new URL(normalizedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return i18n.t('providers:common.validation.baseUrlProtocol');
      }
    } catch {
      return i18n.t('providers:common.validation.baseUrlInvalid');
    }
  }
  if (!draft.hasApiKey && !stripWrappingQuotes(draft.apiKey)) {
    return i18n.t('providers:agy.api.keyRequired');
  }
  return null;
}

export function buildAgyApiUpsertInput(draft: AgyApiProviderDraft): AgyApiProviderUpsertRequest {
  const baseUrl = normalizeAgyApiBaseUrl(draft.baseUrl);
  const apiKey = stripWrappingQuotes(draft.apiKey);
  return {
    ...(draft.id?.trim() ? { id: draft.id.trim() } : {}),
    name: draft.name.trim(),
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    models: serializeProviderModels(draft.models),
    enabled: draft.enabled,
  };
}

export function buildAgyFetchModelsInput(draft: AgyApiProviderDraft): AgyApiFetchModelsRequest {
  const baseUrl = normalizeAgyApiBaseUrl(draft.baseUrl);
  const apiKey = stripWrappingQuotes(draft.apiKey);
  return {
    ...(draft.id?.trim() ? { providerId: draft.id.trim() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

export function mergeFetchedAgyModels(
  existing: readonly ClaudeProviderModelEntry[],
  fetched: readonly ClaudeProviderModelEntry[],
): ClaudeProviderModelEntry[] {
  return mergeFetchedClaudeModels(existing, fetched);
}

export function addManualAgyModel(
  existing: readonly ClaudeProviderModelEntry[],
  rawModelId: string,
  customDisplayName?: string,
): ClaudeProviderModelEntry[] {
  return addManualClaudeModel(existing, rawModelId, customDisplayName);
}

export function removeAgyModel(
  existing: readonly ClaudeProviderModelEntry[],
  modelId: string,
): ClaudeProviderModelEntry[] {
  return existing.filter((m) => m.id !== modelId);
}

export function toggleAgyModelEnabled(
  existing: readonly ClaudeProviderModelEntry[],
  modelId: string,
  enabled?: boolean,
): ClaudeProviderModelEntry[] {
  return toggleClaudeModelEnabled(existing, modelId, enabled);
}

export {
  countEnabledClaudeModels as countEnabledAgyModels,
  filterClaudeProviderModels as filterAgyApiModels,
  setFilteredClaudeModelsEnabled as setFilteredAgyModelsEnabled,
};
