/**
 * Purpose: Pure DOM-free selection, initial-badge, and catalog-filter helpers for the 2-pane Model Providers settings view.
 * Context: Powers EnginesSettingsSection, ProviderRailSidebar, CustomProviderDetailPane, and AntigravityDetailPane.
 * Exports/Usage: Export ProviderSelection and pure helper functions from './providerSplitModel.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import type {
  AgyApiProviderProfile,
  CatalogModelEntry,
  ClaudeProviderModelEntry,
  ClaudeProviderProfile,
  EngineRuntimeStatus,
} from '../../types/index.ts';
import { countEnabledClaudeModels } from './claudeProviderModel.ts';

export type ProviderSelection =
  | 'create'
  | 'import'
  | 'agy'
  | { readonly kind: 'smart-routes' }
  | { readonly kind: 'agy-api'; readonly providerId: string }
  | { readonly providerId: string };

export const SMART_ROUTES_SELECTION: ProviderSelection = { kind: 'smart-routes' };

export function isSmartRoutesSelection(
  selection: ProviderSelection,
): selection is { readonly kind: 'smart-routes' } {
  return typeof selection === 'object' && 'kind' in selection && selection.kind === 'smart-routes';
}

export function isAgyApiSelection(
  selection: ProviderSelection,
): selection is { readonly kind: 'agy-api'; readonly providerId: string } {
  return typeof selection === 'object' && 'kind' in selection && selection.kind === 'agy-api';
}

export function isClaudeProviderSelection(
  selection: ProviderSelection,
): selection is { readonly providerId: string } {
  return typeof selection === 'object' && !('kind' in selection) && 'providerId' in selection;
}

export function resolveProviderBadgeInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'C';
  return trimmed.charAt(0).toUpperCase();
}

export function resolveDefaultProviderSelection(
  providers: readonly ClaudeProviderProfile[],
  activeProviderId: string | null,
): ProviderSelection {
  if (activeProviderId && providers.some((p) => p.id === activeProviderId)) {
    return { providerId: activeProviderId };
  }
  return 'agy';
}

export function reconcileProviderSelection(
  current: ProviderSelection,
  providers: readonly ClaudeProviderProfile[],
  activeProviderId: string | null,
  hasUserSelected: boolean,
  agyApiProviders: readonly AgyApiProviderProfile[] = [],
): ProviderSelection {
  if (isSmartRoutesSelection(current)) return current;
  if (isAgyApiSelection(current)) {
    return agyApiProviders.some((p) => p.id === current.providerId)
      ? current
      : resolveDefaultProviderSelection(providers, activeProviderId);
  }
  if (
    !hasUserSelected &&
    current === 'agy' &&
    activeProviderId &&
    providers.some((p) => p.id === activeProviderId)
  ) {
    return { providerId: activeProviderId };
  }
  if (isClaudeProviderSelection(current) && !providers.some((p) => p.id === current.providerId)) {
    return resolveDefaultProviderSelection(providers, activeProviderId);
  }
  return current;
}

function providerSelectionKey(sel: ProviderSelection): string {
  if (typeof sel === 'string') return `str:${sel}`;
  if (isSmartRoutesSelection(sel)) return 'kind:smart-routes';
  if (isAgyApiSelection(sel)) return `agy-api:${sel.providerId}`;
  return `claude:${sel.providerId}`;
}

export function isProviderSelectionMatch(a: ProviderSelection, b: ProviderSelection): boolean {
  return providerSelectionKey(a) === providerSelectionKey(b);
}

export function filterAgyCatalogModels(
  models: readonly CatalogModelEntry[],
  query: string,
): CatalogModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...models];
  return models.filter(
    (m) =>
      m.name.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      (m.group ?? '').toLowerCase().includes(q) ||
      (m.description ?? '').toLowerCase().includes(q),
  );
}

export function isAntigravityConfigured(status: Pick<EngineRuntimeStatus, 'loggedIn' | 'authSource'>): boolean {
  return Boolean(status.loggedIn && status.authSource !== 'unauthenticated');
}

export function countAgyCatalogModels(models: readonly CatalogModelEntry[]): { enabled: number; total: number } {
  let enabled = 0;
  let total = 0;
  for (const m of models) {
    if (m.engine !== 'agy') continue;
    total += 1;
    if (m.enabled !== false) enabled += 1;
  }
  return { enabled, total };
}

export function partitionAgyCatalogModels(models: readonly CatalogModelEntry[]): {
  enabled: CatalogModelEntry[];
  disabled: CatalogModelEntry[];
} {
  const enabled: CatalogModelEntry[] = [];
  const disabled: CatalogModelEntry[] = [];
  for (const m of models) {
    if (m.enabled === false) disabled.push(m);
    else enabled.push(m);
  }
  return { enabled, disabled };
}

export function computeNextDisabledAgyModelIds(
  allModels: readonly CatalogModelEntry[],
  targetModels: readonly CatalogModelEntry[],
  enableTargets: boolean,
): string[] {
  const targetIds = new Set(targetModels.map((m) => m.id));
  const nextDisabled = new Set<string>();
  for (const m of allModels) {
    if (m.enabled === false) nextDisabled.add(m.id);
  }
  for (const id of targetIds) {
    if (enableTargets) nextDisabled.delete(id);
    else nextDisabled.add(id);
  }
  return [...nextDisabled];
}

export function isCustomProviderMainRail(
  profile: ClaudeProviderProfile,
  activeProviderId: string | null,
): boolean {
  if (profile.id === activeProviderId) return true;
  const hasCreds =
    profile.providerKind === 'anthropic-official' ||
    Boolean(profile.authToken?.trim() || profile.apiKey?.trim());
  if (!hasCreds) return false;
  const counts = countEnabledClaudeModels(profile.models);
  return counts.total === 0 || counts.enabled > 0;
}

export function partitionCustomProvidersForRail(
  providers: readonly ClaudeProviderProfile[],
  activeProviderId: string | null,
): {
  mainProviders: ClaudeProviderProfile[];
  inactiveProviders: ClaudeProviderProfile[];
} {
  const mainProviders: ClaudeProviderProfile[] = [];
  const inactiveProviders: ClaudeProviderProfile[] = [];
  for (const p of providers) {
    if (isCustomProviderMainRail(p, activeProviderId)) mainProviders.push(p);
    else inactiveProviders.push(p);
  }
  return { mainProviders, inactiveProviders };
}

export function partitionClaudeModelsByEnabled(models: readonly ClaudeProviderModelEntry[]): {
  enabled: ClaudeProviderModelEntry[];
  disabled: ClaudeProviderModelEntry[];
} {
  const enabled: ClaudeProviderModelEntry[] = [];
  const disabled: ClaudeProviderModelEntry[] = [];
  for (const m of models) {
    if (m.enabled) enabled.push(m);
    else disabled.push(m);
  }
  return { enabled, disabled };
}

export function partitionAgyApiProviders(providers: readonly AgyApiProviderProfile[]): {
  active: AgyApiProviderProfile[];
  inactive: AgyApiProviderProfile[];
} {
  const active: AgyApiProviderProfile[] = [];
  const inactive: AgyApiProviderProfile[] = [];
  for (const p of providers) {
    if (p.enabled) active.push(p);
    else inactive.push(p);
  }
  return { active, inactive };
}
