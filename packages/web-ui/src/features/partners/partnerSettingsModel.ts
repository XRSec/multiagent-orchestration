/**
 * Purpose: Pure DOM-free model helpers for Cindy-style Partner Settings master-detail navigation, capability folding, project grouping, and history search.
 * Context: Powers PartnerRosterRail, PartnerSettingsPanel, and sub-pages while remaining 100% testable under Node >= 22.18.
 * Exports/Usage: Import PARTNER_SETTINGS_MENU_ITEMS, PARTNER_CAPABILITY_FOLD_LIMIT, sortAndFoldCapabilities, groupPartnerProjects, searchPartnerHistory, and summary helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./partnerEditorModel.ts.
 */
import { compareLocaleText, i18n } from '../../i18n/index.ts';
import {
  extractSmartRouteId,
  toScopeKey,
  type CapabilitySkillRecord,
  type CatalogModelEntry,
  type ChatMessageRecord,
  type ConversationRecord,
  type PartnerSkillGrant,
  type RegisteredPartnerRecord,
  type RoutineRecord,
  type ScopeKey,
  type SkillPoolKind,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { isDefaultPartnerId, type PartnerEditorDraft } from './partnerEditorModel.ts';

export type PartnerSubPageId =
  | 'profile'
  | 'personality'
  | 'memory'
  | 'projects'
  | 'automations'
  | 'model'
  | 'capabilities'
  | 'history'
  | 'advanced';

export type PartnerSettingsPageId = 'home' | PartnerSubPageId;

export interface PartnerSettingsMenuItem {
  readonly id: PartnerSubPageId;
  readonly label: string;
  readonly description: string;
}

function createMenuItem(id: PartnerSubPageId): PartnerSettingsMenuItem {
  return {
    id,
    get label() {
      return i18n.t(`partners:settings.menu.${id}.label`);
    },
    get description() {
      return i18n.t(`partners:settings.menu.${id}.description`);
    },
  };
}

export const PARTNER_SETTINGS_MENU_ITEMS: readonly PartnerSettingsMenuItem[] = [
  createMenuItem('profile'),
  createMenuItem('personality'),
  createMenuItem('memory'),
  createMenuItem('projects'),
  createMenuItem('automations'),
  createMenuItem('model'),
  createMenuItem('capabilities'),
  createMenuItem('history'),
  createMenuItem('advanced'),
];

export const PARTNER_CAPABILITY_FOLD_LIMIT = 4;

export interface CapabilityToggleItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly pinned?: boolean;
  readonly meta?: string;
  readonly pool?: SkillPoolKind;
}

function appendSkillPoolItem(
  map: Map<string, CapabilityToggleItem>,
  s: CapabilitySkillRecord,
  pool: SkillPoolKind,
  grant: PartnerSkillGrant | undefined,
): void {
  const isBot = pool === 'bot';
  map.set(s.id, {
    id: s.id,
    name: s.name || s.id,
    description: s.description || i18n.t(isBot ? 'partners:capabilities.botPoolDesc' : 'partners:capabilities.globalPoolDesc'),
    enabled: Boolean(grant?.enabled),
    pinned: Boolean(grant?.pinned),
    pool,
    meta: i18n.t(isBot ? 'partners:capabilities.botPoolMeta' : 'partners:capabilities.globalPoolMeta'),
  });
}

export function mergePartnerSkillPoolItems(
  globalSkills: readonly CapabilitySkillRecord[],
  botSkills: readonly CapabilitySkillRecord[] | undefined,
  skillGrants: Readonly<Record<string, PartnerSkillGrant>>,
): CapabilityToggleItem[] {
  const map = new Map<string, CapabilityToggleItem>();
  for (const s of globalSkills) {
    appendSkillPoolItem(map, s, s.pool === 'bot' ? 'bot' : 'global', skillGrants[s.id]);
  }
  for (const s of botSkills ?? []) {
    appendSkillPoolItem(map, s, 'bot', skillGrants[s.id]);
  }
  for (const [id, grant] of Object.entries(skillGrants)) {
    if (!map.has(id)) {
      map.set(id, {
        id,
        name: id,
        description: i18n.t('partners:capabilities.configuredGrantDesc'),
        enabled: Boolean(grant.enabled),
        pinned: Boolean(grant.pinned),
      });
    }
  }
  return Array.from(map.values());
}

function syncSkillsTextToken(skillsText: string, skillId: string, enabled: boolean): string {
  const tokens = skillsText.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const next = enabled
    ? (tokens.includes(skillId) ? tokens : [...tokens, skillId])
    : tokens.filter((t) => t !== skillId);
  return next.join(', ');
}

export function buildSkillGrantTogglePatch(
  draft: Pick<PartnerEditorDraft, 'skillGrants' | 'skillsText'>,
  skillId: string,
  enabled: boolean,
): Pick<PartnerEditorDraft, 'skillGrants' | 'skillsText'> {
  const prev = draft.skillGrants[skillId];
  return {
    skillGrants: {
      ...draft.skillGrants,
      [skillId]: { enabled, pinned: enabled ? Boolean(prev?.pinned) : false },
    },
    skillsText: syncSkillsTextToken(draft.skillsText, skillId, enabled),
  };
}

export function buildSkillPinTogglePatch(
  draft: Pick<PartnerEditorDraft, 'skillGrants' | 'skillsText'>,
  skillId: string,
  pinned: boolean,
): Pick<PartnerEditorDraft, 'skillGrants' | 'skillsText'> {
  return {
    skillGrants: {
      ...draft.skillGrants,
      [skillId]: { enabled: true, pinned },
    },
    skillsText: syncSkillsTextToken(draft.skillsText, skillId, true),
  };
}

export interface FoldedCapabilityGroup<T extends CapabilityToggleItem> {
  readonly total: number;
  readonly enabledCount: number;
  readonly visible: readonly T[];
  readonly hiddenCount: number;
  readonly canToggleFold: boolean;
}

export interface PartnerProjectGroup {
  readonly cwd: string;
  readonly label: string;
  readonly conversations: readonly ConversationRecord[];
  readonly latestUpdatedAt: string;
}

export interface PartnerHistoryItem {
  readonly conversation: ConversationRecord;
  readonly matchingMessages: readonly ChatMessageRecord[];
  readonly latestUpdatedAt: string;
}

export function partnerIdMatches(candidateId: string | null | undefined, targetPartnerId: string): boolean {
  const a = (candidateId ?? '').trim();
  const b = targetPartnerId.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  return isDefaultPartnerId(a) && isDefaultPartnerId(b);
}

export function conversationInvolvesPartner(conv: ConversationRecord, partnerId: string): boolean {
  if (conv.trashedAt) return false;
  if (partnerIdMatches(conv.dedicatedPartnerId, partnerId)) return true;
  return conv.members.some((m) => partnerIdMatches(m.partnerId, partnerId));
}

export function reconcileSelectedPartnerId(
  selectedPartnerId: string | null,
  partners: readonly RegisteredPartnerRecord[],
): string | null {
  if (!partners || partners.length === 0) return null;
  if (selectedPartnerId && partners.some((p) => p.partnerId === selectedPartnerId)) {
    return selectedPartnerId;
  }
  const defaultPartner = partners.find((p) => isDefaultPartnerId(p.partnerId));
  return defaultPartner?.partnerId ?? partners[0]!.partnerId;
}

export function sortAndFoldCapabilities<T extends CapabilityToggleItem>(
  items: readonly T[],
  query: string,
  expanded: boolean,
  foldLimit = PARTNER_CAPABILITY_FOLD_LIMIT,
): FoldedCapabilityGroup<T> {
  const cleanQuery = query.trim().toLowerCase();
  const filtered = cleanQuery
    ? items.filter((item) =>
        `${item.name} ${item.id} ${item.description} ${item.meta ?? ''}`.toLowerCase().includes(cleanQuery),
      )
    : [...items];
  const ordered = [...filtered].sort((a, b) => Number(b.enabled) - Number(a.enabled));
  const enabledCount = items.reduce((acc, item) => acc + (item.enabled ? 1 : 0), 0);
  const searching = cleanQuery.length > 0;
  const shouldFold = !searching && !expanded && ordered.length > foldLimit + 1;
  const visible = shouldFold ? ordered.slice(0, foldLimit) : ordered;
  const hiddenCount = shouldFold ? ordered.length - foldLimit : 0;
  return {
    total: ordered.length,
    enabledCount,
    visible,
    hiddenCount,
    canToggleFold: !searching && ordered.length > foldLimit + 1,
  };
}

function formatCwdLabel(cwd: string): string {
  const clean = cwd.trim();
  if (!clean || clean === '.') return i18n.t('partners:projects.defaultWorkspace');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

export function groupPartnerProjects(
  conversations: readonly ConversationRecord[],
  partnerId: string,
): PartnerProjectGroup[] {
  const matched = conversations.filter((conv) => conversationInvolvesPartner(conv, partnerId));
  const byCwd = new Map<string, ConversationRecord[]>();
  for (const conv of matched) {
    const key = conv.cwd.trim() || '.';
    const list = byCwd.get(key) ?? [];
    list.push(conv);
    byCwd.set(key, list);
  }
  const groups: PartnerProjectGroup[] = [];
  for (const [cwd, list] of byCwd.entries()) {
    const sorted = [...list].sort((a, b) => compareLocaleText(b.updatedAt, a.updatedAt));
    groups.push({
      cwd,
      label: formatCwdLabel(cwd),
      conversations: sorted,
      latestUpdatedAt: sorted[0]?.updatedAt ?? '',
    });
  }
  return groups.sort((a, b) => compareLocaleText(b.latestUpdatedAt, a.latestUpdatedAt));
}

export function filterPartnerRoutines(
  routines: readonly RoutineRecord[],
  partnerId: string,
): RoutineRecord[] {
  return routines.filter((r) => partnerIdMatches(r.partnerId, partnerId));
}

export function searchPartnerHistory(
  conversations: readonly ConversationRecord[],
  messagesByScope: Readonly<Record<ScopeKey, ChatMessageRecord[]>>,
  partnerId: string,
  query: string,
): PartnerHistoryItem[] {
  const cleanQuery = query.trim().toLowerCase();
  const partnerConvs = conversations
    .filter((conv) => conversationInvolvesPartner(conv, partnerId))
    .sort((a, b) => compareLocaleText(b.updatedAt, a.updatedAt));
  const results: PartnerHistoryItem[] = [];
  for (const conv of partnerConvs) {
    const rootMessages = messagesByScope[toScopeKey(conv.id, null)] ?? [];
    const matchingMessages = cleanQuery
      ? rootMessages.filter((m) => m.content.toLowerCase().includes(cleanQuery))
      : rootMessages.slice(-2);
    const titleOrCwdMatch =
      !cleanQuery || `${conv.title} ${conv.cwd}`.toLowerCase().includes(cleanQuery);
    if (!cleanQuery || titleOrCwdMatch || matchingMessages.length > 0) {
      results.push({
        conversation: conv,
        matchingMessages: matchingMessages.slice(-3),
        latestUpdatedAt: conv.updatedAt,
      });
    }
  }
  return results;
}

export function hasPartnerCustomModelConfig(
  draft: Pick<PartnerEditorDraft, 'defaultModel' | 'modelTier' | 'passiveModels' | 'fallbackModels'>,
): boolean {
  return Boolean(
    draft.defaultModel.trim() ||
    draft.modelTier !== 'inherit' ||
    draft.fallbackModels.length > 0 ||
    draft.passiveModels?.agy?.trim() ||
    draft.passiveModels?.['claude-code']?.trim(),
  );
}

export function buildPartnerDefaultModelResetPatch(): Partial<PartnerEditorDraft> {
  return {
    defaultModel: '',
    agyModel: '',
    claudeModel: '',
    modelTier: 'inherit',
    passiveModels: null,
    fallbackModels: [],
    ultracode: false,
    fastMode: false,
  };
}

export interface PartnerMenuSummaryInput {
  readonly partner: RegisteredPartnerRecord;
  readonly draft: PartnerEditorDraft;
  readonly projectGroupsCount: number;
  readonly conversationCount: number;
  readonly routines: readonly RoutineRecord[];
  readonly memoryDigestCount: number;
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly modelsCatalog?: readonly CatalogModelEntry[];
  readonly defaultStartupModel?: string | null;
}

export interface FormatCatalogOrRouteOptions {
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly modelsCatalog?: readonly CatalogModelEntry[];
  readonly includeProvider?: boolean;
}

export function formatCatalogOrRouteLabel(
  rawModel: string | null | undefined,
  options?: FormatCatalogOrRouteOptions,
): string | null {
  const clean = rawModel?.trim();
  if (!clean) return null;
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const matchedRoute = options?.smartRoutes?.find((r) => r.id === routeId);
    return `✨ ${matchedRoute?.name.trim() || routeId}`;
  }
  const matched = options?.modelsCatalog?.find((m) => m.id === clean);
  const name = matched?.name?.trim() || clean;
  if (!options?.includeProvider || !matched) return name;
  const provider = matched.providerName?.trim() || (matched.engine === 'agy' ? 'Antigravity' : 'Claude Code');
  return `${provider} · ${name}`;
}

function resolvePartnerModelMenuSummary(input: PartnerMenuSummaryInput): string {
  const { draft, smartRoutes, modelsCatalog, defaultStartupModel } = input;
  if (!hasPartnerCustomModelConfig(draft)) {
    const inherited = formatCatalogOrRouteLabel(defaultStartupModel, { smartRoutes, modelsCatalog });
    return inherited ? i18n.t('partners:settings.summary.modelInherited', { model: inherited }) : i18n.t('partners:settings.summary.modelDefault');
  }
  const explicit = formatCatalogOrRouteLabel(draft.defaultModel, { smartRoutes, modelsCatalog, includeProvider: true });
  return explicit ?? i18n.t('partners:settings.summary.modelCustomPolicy');
}

export function resolvePartnerMenuSummaries(
  input: PartnerMenuSummaryInput,
): Record<PartnerSubPageId, string> {
  const { draft, partner, projectGroupsCount, conversationCount, routines, memoryDigestCount } = input;
  const soulLines = draft.soulMarkdown.trim() ? draft.soulMarkdown.split(/\r?\n/).length : 0;
  const enabledRoutines = routines.filter((r) => r.enabled).length;
  const enabledSkills = Object.values(draft.skillGrants).filter((g) => g.enabled).length;
  const displayId = isDefaultPartnerId(partner.partnerId) ? 'default' : partner.partnerId;
  const capBase = i18n.t('partners:settings.summary.capabilitiesBase', { skills: enabledSkills, mcp: draft.mcpRows.length });
  return {
    profile: `@${displayId}`,
    personality: soulLines > 0 ? i18n.t('partners:settings.summary.soulLines', { count: soulLines }) : i18n.t('partners:settings.summary.soulEmpty'),
    memory: memoryDigestCount > 0 ? i18n.t('partners:settings.summary.memoryDigests', { count: memoryDigestCount }) : i18n.t('partners:settings.summary.memoryFallback'),
    projects: conversationCount > 0 ? i18n.t('partners:settings.summary.projectsCount', { projects: projectGroupsCount, conversations: conversationCount }) : i18n.t('partners:settings.summary.projectsEmpty'),
    automations: routines.length > 0 ? i18n.t('partners:settings.summary.automationsCount', { enabled: enabledRoutines, total: routines.length }) : i18n.t('partners:settings.summary.automationsEmpty'),
    model: resolvePartnerModelMenuSummary(input),
    capabilities: draft.mbotControlEnabled ? `${capBase} · ${i18n.t('partners:settings.summary.controlPlane')}` : capBase,
    history: i18n.t('partners:settings.summary.historyCount', { count: conversationCount }),
    advanced: i18n.t('partners:settings.summary.advancedDelegates', { count: draft.delegatesTo.length }),
  };
}
