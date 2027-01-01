/**
 * Purpose: Pure visibility predicates and filters for `guideOnly` partner blueprints.
 * Context: Excludes read-only guide blueprints from chat/dispatch/delegation selection while keeping them visible in Partners Hub.
 * Exports/Usage: Import isGuideOnlyPartner, isSelectablePartner, and filterSelectablePartners from './partnerVisibility.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export interface GuideOnlyPartnerLike {
  readonly guideOnly?: boolean;
  readonly internalOnly?: boolean;
}

/** Returns true when the partner is marked as a non-executable `guideOnly` reference blueprint. */
export function isGuideOnlyPartner(
  partner: GuideOnlyPartnerLike | null | undefined,
): boolean {
  return Boolean(partner?.guideOnly);
}

/** Returns true when the partner exists and is selectable for chat, routines, overrides, or delegation. */
export function isSelectablePartner(
  partner: GuideOnlyPartnerLike | null | undefined,
): boolean {
  return Boolean(partner) && !partner?.guideOnly && !partner?.internalOnly;
}

/** Filters out `guideOnly` reference blueprints while preserving original ordering. */
export function filterSelectablePartners<T extends GuideOnlyPartnerLike>(
  partners: readonly T[],
): T[] {
  return partners.filter((partner) => isSelectablePartner(partner));
}
