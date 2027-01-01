/**
 * Purpose: Engine-scoped model compatibility guard and fallback catalog defaults for UnifiedModelSelector.
 * Context: Prevents AGY-only slugs from appearing under Claude Code rail and vice versa.
 * Exports/Usage: Export FALLBACK_CATALOG_MODELS and isModelEntryCompatibleWithEngine for ./modelSelectorModel.ts and ./index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  isSmartRouteModelId,
  type CatalogModelEntry,
  type HarnessId,
} from '../../types/index.ts';

const CLAUDE_INVALID_MODEL_RE = /^(?:gemini-pro-orchestrator|gemini-(?:4-|3\.|helium\b))/i;
const AGY_INVALID_PREFIX_RE = /^(?:auto|agy|colab|route):?\//i;
const AGY_INVALID_SUFFIX_RE = /\[1m\]$/i;
const FAST_MODE_MODEL_ID_RE = /(?:^|\/|-)(?:opus-5(?:-6|-5)?|fable-5-2)(?:$|\[|-|:)/i;

export const FALLBACK_CATALOG_MODELS: readonly CatalogModelEntry[] = [
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['minimal', 'low', 'medium', 'high'],
    defaultEffort: 'medium',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    engine: 'agy',
    group: 'Direct',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'gemini-pro-orchestrator',
    name: 'Gemini Pro Orchestrator',
    engine: 'agy',
    group: 'Orchestrator',
    isOrchestrator: true,
    effortLevels: ['medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'auto/gemini-4-hydrogen[1m]',
    name: 'Gemini 4 Hydrogen (1M · Fable)',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsUltracode: true,
    available: true,
  },
  {
    id: 'agy/gemini-4-neon',
    name: 'Gemini 4 Neon (CPA)',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsUltracode: true,
    available: true,
  },
  {
    id: 'agy/claude-opus-5-5',
    name: 'Claude Opus 5.5 (CPA)',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: true,
    supportsFastMode: true,
    available: true,
  },
  {
    id: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: true,
    supportsFastMode: true,
    available: true,
  },
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: true,
    supportsFastMode: false,
    available: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: true,
    supportsFastMode: false,
    available: true,
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    engine: 'claude-code',
    group: 'Claude',
    isOrchestrator: false,
    effortLevels: ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    supportsUltracode: true,
    supportsFastMode: false,
    available: true,
  },
];

export interface FastModeControlState {
  readonly showToggle: boolean;
  readonly activeBadge: boolean;
  readonly tooltip: string;
}

export function isFastModeSupportedModel(
  engine: HarnessId,
  activeModel: Pick<CatalogModelEntry, 'id' | 'supportsFastMode'> | undefined,
  modelId?: string | null,
): boolean {
  if (engine !== 'claude-code') return false;
  if (activeModel?.supportsFastMode === true) return true;
  if (activeModel?.supportsFastMode === false) return false;
  const candidateId = (activeModel?.id ?? modelId ?? '').trim();
  return candidateId.length > 0 && FAST_MODE_MODEL_ID_RE.test(candidateId);
}

export function resolveFastModeControlState(
  engine: HarnessId,
  fastModeEnabled: boolean | undefined,
  activeModel?: Pick<CatalogModelEntry, 'id' | 'supportsFastMode'>,
  modelId?: string | null,
): FastModeControlState {
  const supported = isFastModeSupportedModel(engine, activeModel, modelId);
  return {
    showToggle: supported,
    activeBadge: supported && Boolean(fastModeEnabled),
    tooltip: i18n.t('composer:modelSelector.fastModeTooltip'),
  };
}

export function isModelEntryCompatibleWithEngine(
  entry: Pick<CatalogModelEntry, 'id' | 'engine'>,
  engine: HarnessId,
): boolean {
  if (entry.engine !== engine) {
    return false;
  }
  const id = entry.id.trim();
  if (!id) {
    return false;
  }
  if (isSmartRouteModelId(id)) {
    return true;
  }
  if (engine === 'claude-code') {
    return !CLAUDE_INVALID_MODEL_RE.test(id);
  }
  return !AGY_INVALID_PREFIX_RE.test(id) && !AGY_INVALID_SUFFIX_RE.test(id);
}
