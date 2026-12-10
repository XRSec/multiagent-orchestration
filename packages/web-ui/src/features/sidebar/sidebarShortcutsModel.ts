/**
 * Purpose: Pure DOM-free selectors for Sidebar shortcuts visibility and Settings footer health badge state.
 * Context: Kept in a pure .ts module so Node >= 22.18 native type stripping can test it without JSX transpilation.
 * Exports/Usage: Import resolveSidebarSettingsAlert and resolveVisibleSidebarShortcuts.
 * Prerequisites: ../../types/index.ts.
 */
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
      label: '设置 · Daemon 已离线（点击查看连接诊断）',
    };
  }
  if (connectionStatus === 'connecting' || connectionStatus === 'reconnecting') {
    return {
      hasAlert: true,
      tone: 'warn',
      label: connectionStatus === 'connecting' ? '设置 · Daemon 连接中' : '设置 · Daemon 重连中',
    };
  }
  const broker = resolveBrokerHealth(health);
  if (broker.available && !broker.healthy) {
    return {
      hasAlert: true,
      tone: 'warn',
      label: `设置 · ${broker.label}（点击查看诊断）`,
    };
  }
  return {
    hasAlert: false,
    tone: null,
    label: '打开设置中心 (⌘,)',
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
        ? '当前'
        : conv.archivedAt
          ? '已归档'
          : conv.kind === 'group'
            ? '群组'
            : '对话';
    return {
      id: `conv:${conv.id}`,
      section: 'conversations',
      title: conv.title || '未命名协作',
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
        'import history external 导入 历史',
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
        title: candidate.title || '未命名外部会话',
        subtitle: subtitleParts.join(' · ') || undefined,
        badge: '可导入',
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
    subtitle: partner.description || `回车发起或打开协作 · ${partner.defaultHarness}`,
    badge: partner.defaultHarness,
    keywords: `partner agent bot ${partner.partnerId} ${partner.defaultHarness} ${partner.skills.join(' ')}`,
    partnerId: partner.partnerId,
  }));
}

const HUB_QUICK_ACTION_ENTRIES: readonly CommandPaletteEntry[] = [
  {
    id: 'action:hub-partners',
    section: 'actions',
    title: '打开 Hub · 伙伴 (Partners)',
    subtitle: '管理与配置多智能体伙伴',
    keywords: 'hub partners agents 管理 伙伴',
    actionId: 'hub-partners',
  },
  {
    id: 'action:hub-capabilities',
    section: 'actions',
    title: '打开 Hub · 能力中心 (Capabilities)',
    subtitle: '管理 Workspace Skills 与 MCP Servers',
    keywords: 'hub capabilities skills mcp 能力 技能',
    actionId: 'hub-capabilities',
  },
  {
    id: 'action:hub-engines',
    section: 'actions',
    title: '打开 Hub · 引擎与模型 (Engines)',
    subtitle: '查看 AGY / Claude Code 运行时与模型目录',
    keywords: 'hub engines models agy claude 引擎 模型',
    actionId: 'hub-engines',
  },
  {
    id: 'action:hub-routines',
    section: 'actions',
    title: '打开 Hub · 定时任务 (Routines)',
    subtitle: '管理自动化调度与周期任务',
    keywords: 'hub routines schedule cron 定时 任务',
    actionId: 'hub-routines',
  },
  {
    id: 'action:hub-imports',
    section: 'actions',
    title: '打开 Hub · 会话导入 (Imports)',
    subtitle: '扫描并导入本地历史会话',
    keywords: 'hub imports sessions scan 导入 会话',
    actionId: 'hub-imports',
  },
];

function buildQuickActionEntries(activeConversationId: string | null): CommandPaletteEntry[] {
  const hasConv = Boolean(activeConversationId);
  return [
    {
      id: 'action:new-group',
      section: 'actions',
      title: '新建多智能体协作',
      subtitle: '创建新的群组或双边对话',
      keywords: 'new group collaboration create 新建 群组 协作',
      shortcut: '⌘N',
      actionId: 'new-group',
    },
    {
      id: 'action:open-blackboard',
      section: 'actions',
      title: '打开群组黑板 (Blackboard)',
      subtitle: hasConv ? '查看当前群组的 G/S/U 摘要与事件流' : '需先选择一个对话或群组',
      keywords: 'blackboard drawer memory digest 黑板 抽屉 摘要',
      actionId: 'open-blackboard',
    },
    {
      id: 'action:compact-and-learn',
      section: 'actions',
      title: '压缩整理黑板 (Compact & Learn)',
      subtitle: hasConv ? '对当前群组黑板执行压缩并沉淀摘要' : '需先选择一个对话或群组',
      keywords: 'compact learn blackboard summarize 压缩 黑板 沉淀',
      actionId: 'compact-and-learn',
    },
    ...HUB_QUICK_ACTION_ENTRIES,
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
