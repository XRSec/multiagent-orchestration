/**
 * Purpose: Pure DOM-free selectors for Sidebar shortcuts visibility and Settings footer health badge state.
 * Context: Kept in a pure .ts module so Node >= 22.18 native type stripping can test it without JSX transpilation.
 * Exports/Usage: Import resolveSidebarSettingsAlert and resolveVisibleSidebarShortcuts.
 * Prerequisites: ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  DEFAULT_SIDEBAR_SHORTCUTS,
  resolveBrokerHealth,
  type ConnectionStatus,
  type ConversationRecord,
  type DaemonHealthSnapshot,
  type ImportCandidateSummary,
  type RegisteredPartnerRecord,
  type SettingsTabId,
  type SidebarShortcutsConfig,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';

export interface SidebarSettingsAlert {
  readonly hasAlert: boolean;
  readonly tone: 'danger' | 'warn' | null;
  readonly label: string;
}

export function resolveSidebarSettingsAlert(
  connectionStatus: ConnectionStatus,
  health: DaemonHealthSnapshot | null,
): SidebarSettingsAlert {
  if (connectionStatus === 'offline') {
    return {
      hasAlert: true,
      tone: 'danger',
      label: i18n.t('sidebar:shortcuts.settingsOffline'),
    };
  }
  if (connectionStatus === 'connecting' || connectionStatus === 'reconnecting') {
    return {
      hasAlert: true,
      tone: 'warn',
      label: i18n.t(connectionStatus === 'connecting' ? 'sidebar:shortcuts.settingsConnecting' : 'sidebar:shortcuts.settingsReconnecting'),
    };
  }
  const broker = resolveBrokerHealth(health);
  if (broker.available && !broker.healthy) {
    return {
      hasAlert: true,
      tone: 'warn',
      label: i18n.t('sidebar:shortcuts.settingsBrokerAlert', { label: broker.label }),
    };
  }
  return {
    hasAlert: false,
    tone: null,
    label: i18n.t('sidebar:shortcuts.openSettingsCenter'),
  };
}

export type VisibleSidebarShortcutId = 'partners' | 'import-sessions' | 'routines';

export function resolveVisibleSidebarShortcuts(
  shortcuts?: Partial<SidebarShortcutsConfig> | null,
): VisibleSidebarShortcutId[] {
  const cfg = { ...DEFAULT_SIDEBAR_SHORTCUTS, ...(shortcuts ?? {}) };
  const visible: VisibleSidebarShortcutId[] = [];
  if (cfg.partners) visible.push('partners');
  if (cfg.importSession) visible.push('import-sessions');
  if (cfg.routines) visible.push('routines');
  return visible;
}

export interface ConversationLifecyclePartitions {
  readonly active: ConversationRecord[];
  readonly archived: ConversationRecord[];
  readonly trashed: ConversationRecord[];
}

export function isHiddenSourceSessionConversation(conv: ConversationRecord): boolean {
  return conv.meta?.hiddenInSidebar === true;
}

export function partitionConversationsByLifecycle(
  conversations: readonly ConversationRecord[],
): ConversationLifecyclePartitions {
  const active: ConversationRecord[] = [];
  const archived: ConversationRecord[] = [];
  const trashed: ConversationRecord[] = [];
  for (const conv of conversations) {
    if (isHiddenSourceSessionConversation(conv)) continue;
    if (conv.trashedAt) trashed.push(conv);
    else if (conv.archivedAt) archived.push(conv);
    else active.push(conv);
  }
  return { active, archived, trashed };
}

export function partitionActiveAndArchivedConversations(
  conversations: readonly ConversationRecord[],
): { active: ConversationRecord[]; archived: ConversationRecord[] } {
  const { active, archived } = partitionConversationsByLifecycle(conversations);
  return { active, archived };
}

export type CommandPaletteSection = 'conversations' | 'partners' | 'imports' | 'actions';

export type CommandPaletteActionId =
  | 'new-group'
  | 'open-blackboard'
  | 'compact-and-learn'
  | 'hub-partners'
  | 'hub-capabilities'
  | 'hub-engines'
  | 'hub-routines'
  | 'hub-imports';

export type CommandPaletteImportCandidate = ImportCandidateSummary & {
  readonly harness?: string | null;
  readonly sourceLabel?: string;
};

export interface CommandPaletteEntry {
  readonly id: string;
  readonly section: CommandPaletteSection;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly sourceBadge?: string;
  readonly keywords: string;
  readonly shortcut?: string;
  readonly conversationId?: string;
  readonly partnerId?: string;
  readonly actionId?: CommandPaletteActionId;
  readonly importCandidate?: ImportCandidateSummary;
}

export interface CommandPaletteInput {
  readonly conversations: readonly ConversationRecord[];
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly activeConversationId: string | null;
  readonly importCandidates?: readonly CommandPaletteImportCandidate[];
}

function buildConversationEntries(
  conversations: readonly ConversationRecord[],
  partners: readonly RegisteredPartnerRecord[],
  activeConversationId: string | null,
): CommandPaletteEntry[] {
  const partnerNames = new Map(partners.map((p) => [p.partnerId, p.name]));
  const visible = conversations
    .filter((c) => !c.trashedAt && !isHiddenSourceSessionConversation(c))
    .slice()
    .sort((a, b) => {
      if (Boolean(a.archivedAt) !== Boolean(b.archivedAt)) return a.archivedAt ? 1 : -1;
      return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
    });
  return visible.map((conv) => {
    const memberLabels = conv.members.map((m) => partnerNames.get(m.partnerId) ?? m.partnerId);
    const badge =
      conv.id === activeConversationId
        ? i18n.t('sidebar:shortcuts.badgeCurrent')
        : conv.archivedAt
          ? i18n.t('sidebar:shortcuts.badgeArchived')
          : conv.kind === 'group'
            ? i18n.t('sidebar:shortcuts.badgeGroup')
            : i18n.t('sidebar:shortcuts.badgeChat');
    return {
      id: `conv:${conv.id}`,
      section: 'conversations',
      title: conv.title || i18n.t('sidebar:shortcuts.untitledCollaboration'),
      subtitle: memberLabels.length > 0 ? `${memberLabels.join(' · ')} · ${conv.cwd}` : conv.cwd,
      badge,
      keywords: `conversation group chat ${conv.cwd} ${memberLabels.join(' ')}`,
      conversationId: conv.id,
    };
  });
}

function resolveImportSourceMeta(candidate: CommandPaletteImportCandidate): {
  sourceBadge: string;
  harnessHint: string;
} {
  const raw = candidate.source.toLowerCase();
  const isClaude = raw === 'claude' || raw === 'claude-code';
  const baseLabel = candidate.sourceLabel?.trim() || (isClaude ? 'Claude Code' : 'Antigravity');
  const harnessHint = candidate.harness?.trim() || (isClaude ? 'claude-code' : 'agy');
  const sourceBadge = candidate.variantLabel?.trim()
    ? `${baseLabel} · ${candidate.variantLabel.trim()}`
    : baseLabel;
  return { sourceBadge, harnessHint };
}

function buildImportEntries(
  importCandidates?: readonly CommandPaletteImportCandidate[],
): CommandPaletteEntry[] {
  if (!importCandidates || importCandidates.length === 0) return [];
  return importCandidates
    .filter((candidate) => !candidate.alreadyImported)
    .slice()
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .map((candidate) => {
      const { sourceBadge, harnessHint } = resolveImportSourceMeta(candidate);
      const subtitleParts = [
        candidate.detectedAgent?.trim(),
        candidate.model?.trim(),
        candidate.cwd.trim(),
      ].filter((part): part is string => Boolean(part));
      const keywords = [
        i18n.t('sidebar:shortcuts.importKeywords'),
        candidate.source,
        candidate.sourceLabel,
        harnessHint,
        candidate.cwd,
        candidate.detectedAgent,
        candidate.model,
        candidate.variantLabel,
        candidate.externalId,
      ]
        .filter(Boolean)
        .join(' ');
      return {
        id: `import:${candidate.source}:${candidate.externalId}`,
        section: 'imports',
        title: candidate.title || i18n.t('sidebar:shortcuts.untitledExternalSession'),
        subtitle: subtitleParts.join(' · ') || undefined,
        badge: i18n.t('sidebar:shortcuts.badgeImportable'),
        sourceBadge,
        keywords,
        importCandidate: candidate,
      };
    });
}

function buildPartnerEntries(partners: readonly RegisteredPartnerRecord[]): CommandPaletteEntry[] {
  return filterSelectablePartners(partners).map((partner) => ({
    id: `partner:${partner.partnerId}`,
    section: 'partners',
    title: partner.name,
    subtitle: partner.description || i18n.t('sidebar:shortcuts.partnerSubtitleFallback', { harness: partner.defaultHarness }),
    badge: partner.defaultHarness,
    keywords: `partner agent bot ${partner.partnerId} ${partner.defaultHarness} ${(partner.skills ?? []).join(' ')}`,
    partnerId: partner.partnerId,
  }));
}

function buildHubQuickActionEntries(): CommandPaletteEntry[] {
  return [
    {
      id: 'action:hub-partners',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.hubPartnersTitle'),
      subtitle: i18n.t('sidebar:shortcuts.hubPartnersSub'),
      keywords: i18n.t('sidebar:shortcuts.hubPartnersKeywords'),
      actionId: 'hub-partners',
    },
    {
      id: 'action:hub-capabilities',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.hubCapabilitiesTitle'),
      subtitle: i18n.t('sidebar:shortcuts.hubCapabilitiesSub'),
      keywords: i18n.t('sidebar:shortcuts.hubCapabilitiesKeywords'),
      actionId: 'hub-capabilities',
    },
    {
      id: 'action:hub-engines',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.hubEnginesTitle'),
      subtitle: i18n.t('sidebar:shortcuts.hubEnginesSub'),
      keywords: i18n.t('sidebar:shortcuts.hubEnginesKeywords'),
      actionId: 'hub-engines',
    },
    {
      id: 'action:hub-routines',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.hubRoutinesTitle'),
      subtitle: i18n.t('sidebar:shortcuts.hubRoutinesSub'),
      keywords: i18n.t('sidebar:shortcuts.hubRoutinesKeywords'),
      actionId: 'hub-routines',
    },
    {
      id: 'action:hub-imports',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.hubImportsTitle'),
      subtitle: i18n.t('sidebar:shortcuts.hubImportsSub'),
      keywords: i18n.t('sidebar:shortcuts.hubImportsKeywords'),
      actionId: 'hub-imports',
    },
  ];
}

function buildQuickActionEntries(activeConversationId: string | null): CommandPaletteEntry[] {
  const hasConv = Boolean(activeConversationId);
  return [
    {
      id: 'action:new-group',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.newGroupTitle'),
      subtitle: i18n.t('sidebar:shortcuts.newGroupSub'),
      keywords: i18n.t('sidebar:shortcuts.newGroupKeywords'),
      shortcut: '⌘N',
      actionId: 'new-group',
    },
    {
      id: 'action:open-blackboard',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.openBlackboardTitle'),
      subtitle: i18n.t(hasConv ? 'sidebar:shortcuts.openBlackboardSubActive' : 'sidebar:shortcuts.openBlackboardSubEmpty'),
      keywords: i18n.t('sidebar:shortcuts.openBlackboardKeywords'),
      actionId: 'open-blackboard',
    },
    {
      id: 'action:compact-and-learn',
      section: 'actions',
      title: i18n.t('sidebar:shortcuts.compactLearnTitle'),
      subtitle: i18n.t(hasConv ? 'sidebar:shortcuts.compactLearnSubActive' : 'sidebar:shortcuts.compactLearnSubEmpty'),
      keywords: i18n.t('sidebar:shortcuts.compactLearnKeywords'),
      actionId: 'compact-and-learn',
    },
    ...buildHubQuickActionEntries(),
  ];
}

export function buildCommandPaletteEntries(input: CommandPaletteInput): CommandPaletteEntry[] {
  return [
    ...buildConversationEntries(input.conversations, input.partners, input.activeConversationId),
    ...buildPartnerEntries(input.partners),
    ...buildImportEntries(input.importCandidates),
    ...buildQuickActionEntries(input.activeConversationId),
  ];
}

export function resolveHubTabForAction(actionId: CommandPaletteActionId): SettingsTabId | null {
  if (actionId === 'hub-partners') return 'partners';
  if (actionId === 'hub-capabilities') return 'capabilities';
  if (actionId === 'hub-engines') return 'engines';
  if (actionId === 'hub-routines') return 'routines';
  if (actionId === 'hub-imports') return 'imports';
  return null;
}

function scorePaletteEntry(entry: CommandPaletteEntry, terms: readonly string[]): number {
  const titleLower = entry.title.toLowerCase();
  const joined = terms.join(' ');
  if (titleLower === joined) return 3;
  if (titleLower.startsWith(joined)) return 2;
  if (terms.every((t) => titleLower.includes(t))) return 1;
  return 0;
}

export function filterCommandPaletteEntries(
  entries: readonly CommandPaletteEntry[],
  rawQuery: string,
): CommandPaletteEntry[] {
  const trimmed = rawQuery.trim();
  const prefix = trimmed[0];
  const sectionFilter: CommandPaletteSection | null =
    prefix === '>' ? 'actions' : prefix === '@' ? 'partners' : prefix === '#' ? 'conversations' : null;
  const body = (sectionFilter ? trimmed.slice(1) : trimmed).trim().toLowerCase();
  const terms = body ? body.split(/\s+/).filter(Boolean) : [];
  const scoped = sectionFilter ? entries.filter((e) => e.section === sectionFilter) : entries;

  if (terms.length === 0) {
    if (sectionFilter) return [...scoped];
    const convs = scoped.filter((e) => e.section === 'conversations').slice(0, 6);
    const partners = scoped.filter((e) => e.section === 'partners').slice(0, 5);
    const imports = scoped.filter((e) => e.section === 'imports').slice(0, 5);
    const actions = scoped.filter((e) => e.section === 'actions');
    return [...convs, ...partners, ...imports, ...actions];
  }

  return scoped
    .filter((entry) => {
      const haystack = `${entry.title} ${entry.subtitle ?? ''} ${entry.badge ?? ''} ${entry.sourceBadge ?? ''} ${entry.keywords}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    })
    .sort((a, b) => scorePaletteEntry(b, terms) - scorePaletteEntry(a, terms));
}
