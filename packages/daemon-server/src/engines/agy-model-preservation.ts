/**
 * Purpose: Pure Antigravity model preservation across account switches/restarts and runtime fallback notice detection.
 * Context: Prevents silent resets of valid AGY models while surfacing explicit AgyModelFallbackNotice when unavailable or overridden.
 * Exports/Usage: Export resolvePreservedAgyModel and detectAgyRuntimeModelFallback from './agy-model-preservation.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, @multiagent/agent-bridge/contracts, ../contracts.ts.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { AgyModelFallbackNotice } from '@multiagent/agent-bridge/contracts';
import type { CatalogModelEntry } from '../contracts.ts';

export interface ResolvePreservedAgyModelInput {
  readonly requestedModelId?: string | null;
  readonly previousModelId?: string | null;
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly disabledModelIds?: readonly string[];
}

export interface ResolvePreservedAgyModelResult {
  readonly effectiveModelId?: string;
  readonly preserved: boolean;
  readonly fallbackNotice?: AgyModelFallbackNotice;
}

function normalizeModelId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function inferFamily(modelId: string): 'gemini' | 'claude' | 'other' {
  const lower = modelId.toLowerCase();
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('claude')) return 'claude';
  return 'other';
}

function pickFallbackModel(
  alternatives: readonly CatalogModelEntry[],
  requestedId: string,
  preferOrchestrator: boolean,
): CatalogModelEntry | undefined {
  if (alternatives.length === 0) return undefined;
  const sameRole = alternatives.filter((m) => m.isOrchestrator === preferOrchestrator);
  const pool = sameRole.length > 0 ? sameRole : alternatives;
  const family = inferFamily(requestedId);
  const sameFamily = family === 'other' ? undefined : pool.find((m) => inferFamily(m.id) === family);
  return sameFamily ?? pool[0];
}

function buildFallbackNoticeResult(
  alternatives: readonly CatalogModelEntry[],
  requestedModelId: string,
  preferOrchestrator: boolean,
  reason: string,
): ResolvePreservedAgyModelResult {
  const fallback = pickFallbackModel(alternatives, requestedModelId, preferOrchestrator);
  if (!fallback) return { preserved: false };
  return {
    effectiveModelId: fallback.id,
    preserved: false,
    fallbackNotice: { requestedModelId, resolvedModelId: fallback.id, reason },
  };
}

function listAvailableAgyAlternatives(
  agyCatalog: readonly CatalogModelEntry[],
  candidate: string,
  disabledSet: ReadonlySet<string>,
): CatalogModelEntry[] {
  return agyCatalog.filter(
    (m) => m.id !== candidate && m.available === true && m.enabled !== false && !disabledSet.has(m.id),
  );
}

function resolveUnavailableAgyReason(
  candidate: string,
  matched: CatalogModelEntry | undefined,
  disabledSet: ReadonlySet<string>,
  hasAlternatives: boolean,
): string | undefined {
  if (disabledSet.has(candidate) || matched?.enabled === false) {
    return 'Requested model is disabled in Antigravity settings.';
  }
  if (matched && matched.available === false && hasAlternatives) {
    return 'Requested model is unavailable in the active Antigravity catalog.';
  }
  return undefined;
}

export function resolvePreservedAgyModel(input: ResolvePreservedAgyModelInput): ResolvePreservedAgyModelResult {
  const candidate = normalizeModelId(input.requestedModelId) ?? normalizeModelId(input.previousModelId);
  if (!candidate) return { preserved: false };

  const disabledSet = new Set((input.disabledModelIds ?? []).map((id) => id.trim()).filter(Boolean));
  const agyCatalog = (input.catalogModels ?? []).filter((m) => m.engine === 'agy');
  const availableAlternatives = listAvailableAgyAlternatives(agyCatalog, candidate, disabledSet);

  if (!isModelValidForHarness(candidate, 'agy')) {
    return buildFallbackNoticeResult(availableAlternatives, candidate, false, 'Requested model is not valid for Antigravity.');
  }

  const matched = agyCatalog.find((m) => m.id === candidate);
  const unavailableReason = resolveUnavailableAgyReason(candidate, matched, disabledSet, availableAlternatives.length > 0);
  if (!unavailableReason) {
    return { effectiveModelId: candidate, preserved: true };
  }
  return buildFallbackNoticeResult(availableAlternatives, candidate, matched?.isOrchestrator ?? false, unavailableReason);
}

const AGY_EFFORT_VARIANT_RE = /[-:](?:default|none|minimal|low|medium|high|xhigh|max)$/i;

function normalizeBaseAgyModelId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(AGY_EFFORT_VARIANT_RE, '');
}

export function detectAgyRuntimeModelFallback(
  requestedModelId: string | undefined,
  resolvedModelId: string | undefined,
): AgyModelFallbackNotice | undefined {
  const requested = normalizeModelId(requestedModelId);
  const resolved = normalizeModelId(resolvedModelId);
  if (!requested || !resolved || normalizeBaseAgyModelId(requested) === normalizeBaseAgyModelId(resolved)) {
    return undefined;
  }
  return {
    requestedModelId: requested,
    resolvedModelId: resolved,
    reason: `Antigravity runtime resolved model "${resolved}" instead of requested "${requested}".`,
  };
}
