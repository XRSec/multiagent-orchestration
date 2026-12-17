/**
 * Purpose: Canonical display-name resolver for partner references across Web UI views, lists, badges, and toasts.
 * Context: Eliminates redundant raw @partnerId suffixes when a human-readable display name exists, falling back to partnerId only when blank.
 * Exports/Usage: Export resolvePartnerDisplayName and formatPartnerNamesList from '../../utils/partnerDisplayName.ts'.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), zero DOM/React dependencies.
 */
import { i18n } from '../i18n/index.ts';

export interface PartnerNameLike {
  readonly partnerId: string;
  readonly name?: string | null;
}

const DEFAULT_PARTNER_ALIASES = new Set(['default', 'main', 'antigravity']);
const LEGACY_DEFAULT_PARTNER_NAMES = new Set([
  'antigravity 原生主代理', // i18n-ignore
  'antigravity 原生主代理 (main agent)', // i18n-ignore
  'antigravity 主代理', // i18n-ignore
  'claude code 主代理', // i18n-ignore
  'claude 主代理', // i18n-ignore
]);

function isDefaultAlias(id: string): boolean {
  return DEFAULT_PARTNER_ALIASES.has(id.trim());
}

export function resolvePartnerDisplayName(
  partnerId: string,
  partners?: readonly PartnerNameLike[],
  explicitName?: string | null,
): string {
  const cleanExplicit = typeof explicitName === 'string' ? explicitName.trim() : '';
  if (cleanExplicit.length > 0) return cleanExplicit;
  const cleanId = partnerId.trim();
  if (!cleanId) return '';
  const isDefault = isDefaultAlias(cleanId);
  const match = partners?.find((p) => p.partnerId === cleanId)
    ?? (isDefault ? partners?.find((p) => isDefaultAlias(p.partnerId)) : undefined);
  const matchedName = typeof match?.name === 'string' ? match.name.trim() : '';
  if (isDefault) {
    if (!matchedName || LEGACY_DEFAULT_PARTNER_NAMES.has(matchedName.toLowerCase())) return 'MBot';
    return matchedName;
  }
  return matchedName || cleanId;
}

export function formatPartnerNamesList(
  partnerIds: readonly string[],
  partners?: readonly PartnerNameLike[],
): string {
  return partnerIds.map((id) => resolvePartnerDisplayName(id, partners)).filter(Boolean).join(i18n.t('workspace:utils.listSeparator'));
}
