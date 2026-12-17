/**
 * Purpose: Pure DOM-free types and visibility helpers for Partner selection inside UnifiedModelSelector.
 * Context: Enables single-select click-to-switch between MBot / custom Bots via left rail or footer partner trigger.
 * Exports/Usage: Export SelectorPaneRail, ModelSelectorPartnerOption, ModelSelectorPartnerPickerProps, and pure helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./modelSelectorModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { GroupReplyMode } from '../../types/index.ts';
import type { ModelRailFilter } from './modelSelectorModel.ts';

export type SelectorPaneRail = ModelRailFilter | 'partners';

export type PartnerPickerMode = 'solo' | 'group';

export interface ModelSelectorPartnerOption {
  readonly id: string;
  readonly name: string;
  readonly isDefault?: boolean;
}

export interface ModelSelectorPartnerPickerProps {
  readonly partners: readonly ModelSelectorPartnerOption[];
  readonly selectedId: string;
  readonly onSelectPartner: (partnerId: string) => void;
  readonly mode?: PartnerPickerMode;
  readonly selectedIds?: readonly string[];
  readonly onModeChange?: (mode: PartnerPickerMode) => void;
  readonly onTogglePartner?: (partnerId: string) => void;
  readonly replyMode?: GroupReplyMode;
  readonly onReplyModeChange?: (mode: GroupReplyMode) => void;
}

export interface ModelSelectorPartnerChipView extends ModelSelectorPartnerOption {
  readonly active: boolean;
}

export function resolveModelSelectorPartnerChips(
  partnerPicker?: ModelSelectorPartnerPickerProps,
  query = '',
): readonly ModelSelectorPartnerChipView[] {
  if (!partnerPicker || partnerPicker.partners.length === 0) return [];
  const q = query.trim().toLowerCase();
  const isGroup = partnerPicker.mode === 'group' && Array.isArray(partnerPicker.selectedIds);
  const selectedSet = isGroup ? new Set(partnerPicker.selectedIds) : null;
  return partnerPicker.partners
    .filter((partner) => (q.length === 0 ? true : partner.name.toLowerCase().includes(q) || partner.id.toLowerCase().includes(q)))
    .map((partner) => ({
      ...partner,
      active: selectedSet ? selectedSet.has(partner.id) : partner.id === partnerPicker.selectedId,
    }));
}

export function resolveActivePartnerName(partnerPicker?: ModelSelectorPartnerPickerProps): string {
  const fallbackPartner = i18n.t('composer:partner.fallback');
  if (!partnerPicker || partnerPicker.partners.length === 0) return fallbackPartner;
  if (partnerPicker.mode === 'group' && partnerPicker.selectedIds) {
    const count = partnerPicker.selectedIds.length;
    if (count > 1) return i18n.t('composer:partner.groupCount', { count });
    if (count === 1) {
      const single = partnerPicker.partners.find((p) => p.id === partnerPicker.selectedIds?.[0]);
      return i18n.t('composer:partner.singleGroup', { name: single?.name ?? fallbackPartner });
    }
    return i18n.t('composer:partner.group');
  }
  const active = partnerPicker.partners.find((p) => p.id === partnerPicker.selectedId);
  return active?.name ?? fallbackPartner;
}
