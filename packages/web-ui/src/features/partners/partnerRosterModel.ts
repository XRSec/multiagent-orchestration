/**
 * Purpose: Pure DOM-free category classification, filtering, and counting helpers for Partners Workshop left roster rail.
 * Context: Scales PartnerRosterRail for 33+ partners via 全部 / 核心 / 内置 / 自定义 filter pills without touching DOM APIs.
 * Exports/Usage: Export PartnerRosterCategory, PARTNER_ROSTER_FILTER_OPTIONS, classifyPartnerCategory, filterPartnerRoster, and countPartnerCategories.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./partnerEditorModel.ts, ./partnerSoulMarkdown.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import { filterPartners } from './partnerSoulMarkdown.ts';

export type PartnerRosterCategory = 'all' | 'core' | 'builtin' | 'custom';

export interface PartnerRosterFilterOption {
  readonly id: PartnerRosterCategory;
  readonly label: string;
}

function createRosterFilterOption(id: PartnerRosterCategory): PartnerRosterFilterOption {
  return {
    id,
    get label() {
      return i18n.t(`partners:roster.filters.${id}`);
    },
  };
}

export const PARTNER_ROSTER_FILTER_OPTIONS: readonly PartnerRosterFilterOption[] = [
  createRosterFilterOption('all'),
  createRosterFilterOption('core'),
  createRosterFilterOption('builtin'),
  createRosterFilterOption('custom'),
];

const CORE_PARTNER_IDS = new Set([
  'default',
  'lead-orchestrator',
  'global-assistant',
  'cindy-chief',
  'moadmin',
  'track-dispatcher',
]);

const DEFAULT_BUNDLED_IDS = new Set([
  'default',
  'research-auditor',
  'track-dispatcher',
]);

export function isCorePartner(partner: RegisteredPartnerRecord): boolean {
  return (
    isDefaultPartnerId(partner.partnerId) ||
    Boolean(partner.mbotControlEnabled) ||
    CORE_PARTNER_IDS.has(partner.partnerId)
  );
}

export function isBuiltinPartner(
  partner: RegisteredPartnerRecord,
  bundledIds?: ReadonlySet<string>,
): boolean {
  return Boolean(
    partner.builtIn ||
      partner.readOnly ||
      partner.useDefaultAgent ||
      partner.guideOnly ||
      partner.sourceOrigin === 'builtin' ||
      bundledIds?.has(partner.partnerId) ||
      DEFAULT_BUNDLED_IDS.has(partner.partnerId),
  );
}

export function classifyPartnerCategory(
  partner: RegisteredPartnerRecord,
  bundledIds?: ReadonlySet<string>,
): Exclude<PartnerRosterCategory, 'all'> {
  if (isCorePartner(partner)) return 'core';
  if (isBuiltinPartner(partner, bundledIds)) return 'builtin';
  return 'custom';
}

export function matchesPartnerCategory(
  partner: RegisteredPartnerRecord,
  category: PartnerRosterCategory,
  bundledIds?: ReadonlySet<string>,
): boolean {
  if (category === 'all') return true;
  if (category === 'core') return isCorePartner(partner);
  if (category === 'builtin') return isBuiltinPartner(partner, bundledIds);
  return !isBuiltinPartner(partner, bundledIds);
}

export interface FilterPartnerRosterOptions {
  readonly query: string;
  readonly category: PartnerRosterCategory;
  readonly bundledIds?: ReadonlySet<string>;
}

export function filterPartnerRoster(
  partners: readonly RegisteredPartnerRecord[],
  options: FilterPartnerRosterOptions,
): RegisteredPartnerRecord[] {
  const searched = filterPartners(partners, options.query, 'all');
  if (options.category === 'all') return searched;
  return searched.filter((partner) => matchesPartnerCategory(partner, options.category, options.bundledIds));
}

export function countPartnerCategories(
  partners: readonly RegisteredPartnerRecord[],
  bundledIds?: ReadonlySet<string>,
): Record<PartnerRosterCategory, number> {
  let core = 0;
  let builtin = 0;
  let custom = 0;
  for (const partner of partners) {
    if (isCorePartner(partner)) core += 1;
    if (isBuiltinPartner(partner, bundledIds)) builtin += 1;
    else custom += 1;
  }
  return { all: partners.length, core, builtin, custom };
}
