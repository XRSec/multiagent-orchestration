/**
 * Purpose: Pure DOM-free filtering, family classification, and [1m] context-suffix helpers for SlotModelPickerPopover & Model Slots.
 * Context: Powers searchable/filterable model selection and per-slot / batch "Enable 1M" ([1m]) toggles in ClaudeModelSlotsTable.
 * Exports/Usage: Import filterSlotPickerModels, buildSlotFilterTabs, stripSlot1mSuffix, hasSlot1mSuffix, applySlot1mSuffix, applyAllSlots1mPatch.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ClaudeProviderModelEntry } from '../../types/index.ts';

export const SLOT_MODEL_FILTER_IDS = ['all', 'enabled', 'gemini', 'claude', 'other'] as const;
export type SlotModelFilterId = (typeof SLOT_MODEL_FILTER_IDS)[number];

export interface SlotModelFilterTab {
  readonly id: SlotModelFilterId;
  readonly label: string;
  readonly count: number;
}

export interface SlotModelsRecord {
  readonly sonnetModel: string;
  readonly opusModel: string;
  readonly fableModel: string;
  readonly haikuModel: string;
  readonly subagentModel: string;
  readonly defaultModel: string;
}

export type SlotModelFamily = 'gemini' | 'claude' | 'other';

const GEMINI_RE = /(?:gemini|neon|carbon|hydrogen|argon|flash)/i;
const CLAUDE_RE = /(?:claude|sonnet|opus|haiku|fable)/i;
const CONTEXT_1M_SUFFIX_RE = /\[1m\]$/i;

export function stripSlot1mSuffix(modelId: string): string {
  return modelId.trim().replace(CONTEXT_1M_SUFFIX_RE, '').trim();
}

export function hasSlot1mSuffix(modelId: string): boolean {
  return CONTEXT_1M_SUFFIX_RE.test(modelId.trim());
}

export function applySlot1mSuffix(modelId: string, enabled: boolean): string {
  const bare = stripSlot1mSuffix(modelId);
  if (!bare) return '';
  return enabled ? `${bare}[1m]` : bare;
}

export function isSlotModelSelected(candidateId: string, currentSlotValue: string): boolean {
  const cleanCurrent = stripSlot1mSuffix(currentSlotValue);
  if (!cleanCurrent) return false;
  return stripSlot1mSuffix(candidateId) === cleanCurrent;
}

export function areAllPopulatedSlots1m(slots: SlotModelsRecord): boolean {
  const values = [
    slots.sonnetModel,
    slots.opusModel,
    slots.fableModel,
    slots.haikuModel,
    slots.subagentModel,
    slots.defaultModel,
  ].filter((v) => v.trim().length > 0);
  return values.length > 0 && values.every(hasSlot1mSuffix);
}

export function hasAnyPopulatedSlot1m(slots: SlotModelsRecord): boolean {
  return [
    slots.sonnetModel,
    slots.opusModel,
    slots.fableModel,
    slots.haikuModel,
    slots.subagentModel,
    slots.defaultModel,
  ].some(hasSlot1mSuffix);
}

export function applyAllSlots1mPatch(slots: SlotModelsRecord, enabled: boolean): SlotModelsRecord {
  return {
    sonnetModel: slots.sonnetModel.trim() ? applySlot1mSuffix(slots.sonnetModel, enabled) : slots.sonnetModel,
    opusModel: slots.opusModel.trim() ? applySlot1mSuffix(slots.opusModel, enabled) : slots.opusModel,
    fableModel: slots.fableModel.trim() ? applySlot1mSuffix(slots.fableModel, enabled) : slots.fableModel,
    haikuModel: slots.haikuModel.trim() ? applySlot1mSuffix(slots.haikuModel, enabled) : slots.haikuModel,
    subagentModel: slots.subagentModel.trim() ? applySlot1mSuffix(slots.subagentModel, enabled) : slots.subagentModel,
    defaultModel: slots.defaultModel.trim() ? applySlot1mSuffix(slots.defaultModel, enabled) : slots.defaultModel,
  };
}

export function classifySlotModelFamily(entry: Pick<ClaudeProviderModelEntry, 'id' | 'displayName'>): SlotModelFamily {
  const haystack = `${entry.id} ${entry.displayName ?? ''}`;
  if (GEMINI_RE.test(haystack)) return 'gemini';
  if (CLAUDE_RE.test(haystack)) return 'claude';
  return 'other';
}

export function buildSlotFilterTabs(models: readonly ClaudeProviderModelEntry[]): SlotModelFilterTab[] {
  let enabledCount = 0;
  let geminiCount = 0;
  let claudeCount = 0;
  let otherCount = 0;

  for (const item of models) {
    if (item.enabled) enabledCount += 1;
    const family = classifySlotModelFamily(item);
    if (family === 'gemini') geminiCount += 1;
    else if (family === 'claude') claudeCount += 1;
    else otherCount += 1;
  }

  const base: SlotModelFilterTab[] = [
    { id: 'all', label: i18n.t('providers:claude.slots.picker.tabAll'), count: models.length },
    { id: 'enabled', label: i18n.t('providers:claude.slots.picker.tabEnabled'), count: enabledCount },
    { id: 'gemini', label: 'Gemini', count: geminiCount },
    { id: 'claude', label: 'Claude', count: claudeCount },
    { id: 'other', label: i18n.t('providers:claude.slots.picker.tabOther'), count: otherCount },
  ];

  return base.filter((tab) => tab.id === 'all' || tab.id === 'enabled' || tab.count > 0);
}

function matchesCategory(entry: ClaudeProviderModelEntry, filter: SlotModelFilterId): boolean {
  if (filter === 'all') return true;
  if (filter === 'enabled') return entry.enabled;
  return classifySlotModelFamily(entry) === filter;
}

export function filterSlotPickerModels(
  models: readonly ClaudeProviderModelEntry[],
  query: string,
  filter: SlotModelFilterId = 'all',
): ClaudeProviderModelEntry[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0);
  return models.filter((entry) => {
    if (!matchesCategory(entry, filter)) return false;
    if (terms.length === 0) return true;
    const haystack = `${entry.id} ${entry.displayName ?? ''} ${entry.source ?? ''}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function clampActiveModelIndex(currentIndex: number, totalCount: number): number {
  if (totalCount <= 0) return -1;
  if (currentIndex < 0) return 0;
  if (currentIndex >= totalCount) return totalCount - 1;
  return currentIndex;
}
