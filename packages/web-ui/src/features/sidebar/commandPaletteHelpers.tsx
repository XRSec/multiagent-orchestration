/**
 * Purpose: Helper actions and row components for CommandPaletteDialog, including external session import execution.
 * Context: Keeps CommandPaletteDialog.tsx modular and <= 500 lines while unifying conversations, partners, imports, and actions.
 * Exports/Usage: Export SECTION_LABELS, toPaletteImportCandidates, executePaletteEntry, importAndOpenCandidate, and CommandPaletteRow.
 * Prerequisites: React 19, lucide-react, ../../api/importNormalizers.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import {
  Bot,
  Cpu,
  Clock,
  Download,
  History,
  Layers,
  MessageSquare,
  PanelRightOpen,
  Plus,
  Sparkles,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { toImportCandidateSummary } from '../../api/importNormalizers.ts';
import { showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  isSoloGroupConversation,
  type ConversationRecord,
  type ImportCandidateSummary,
  type ImportScanResult,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  resolveHubTabForAction,
  type CommandPaletteActionId,
  type CommandPaletteEntry,
  type CommandPaletteImportCandidate,
  type CommandPaletteSection,
} from './sidebarShortcutsModel.ts';

export const SECTION_LABELS: Record<CommandPaletteSection, string> = {
  conversations: '对话与群组',
  partners: '智能体伙伴',
  imports: '可导入历史',
  actions: '快捷操作',
};

const ACTION_ICONS: Record<CommandPaletteActionId, LucideIcon> = {
  'new-group': Plus,
  'open-blackboard': PanelRightOpen,
  'compact-and-learn': Sparkles,
  'hub-partners': Users,
  'hub-capabilities': Layers,
  'hub-engines': Cpu,
  'hub-routines': Clock,
  'hub-imports': Download,
};

export function getEntryIcon(entry: CommandPaletteEntry): LucideIcon {
  if (entry.section === 'conversations') return MessageSquare;
  if (entry.section === 'partners') return Bot;
  if (entry.section === 'imports') return History;
  return entry.actionId ? ACTION_ICONS[entry.actionId] : Sparkles;
}

export function toPaletteImportCandidates(importScan: ImportScanResult | null): CommandPaletteImportCandidate[] {
  if (!importScan || importScan.candidates.length === 0) return [];
  return importScan.candidates.map((cand) => ({
    ...toImportCandidateSummary(cand),
    sourceLabel: cand.sourceLabel,
    harness: cand.sourceCategory === 'claude' ? 'claude-code' : cand.sourceCategory === 'antigravity' ? 'agy' : undefined,
  }));
}

async function activatePartnerGroup(
  partner: RegisteredPartnerRecord,
  conversations: readonly ConversationRecord[],
  defaultCwd: string,
): Promise<void> {
  const existing = conversations.find(
    (c) => !c.archivedAt && !c.trashedAt && isSoloGroupConversation(c, partner.partnerId),
  );
  if (existing) {
    daemonStore.setActiveNav('chat');
    await daemonStore.selectConversation(existing.id);
    return;
  }
  if (daemonStore.getState().connectionStatus === 'offline') {
    daemonStore.openNewCollaborationHome();
    showToast({ kind: 'warning', title: 'Daemon 离线，已切换至新建协作页' });
    return;
  }
  try {
    await daemonStore.createConversation({
      kind: 'group',
      title: partner.name,
      cwd: defaultCwd.trim() || conversations[0]?.cwd || '.',
      members: [{ partnerId: partner.partnerId, harness: partner.defaultHarness, role: 'lead' }],
    });
    showToast({ kind: 'success', title: `已开启与「${partner.name}」的协作` });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '创建协作失败';
    showToast({ kind: 'error', title: '创建协作失败', detail: msg });
  }
}

async function runCompactAndLearn(conversationId: string | null): Promise<void> {
  if (!conversationId) {
    showToast({ kind: 'info', title: '请先选择一个群组或对话' });
    return;
  }
  try {
    const res = await daemonStore.compactBlackboard(conversationId);
    const archived = res.archivedCount ?? 0;
    showToast({
      kind: 'success',
      title: '黑板已压缩整理',
      detail: archived > 0 ? `已归档 ${archived} 条历史事件` : '当前黑板已是最新精简状态',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '压缩失败';
    showToast({ kind: 'error', title: '黑板压缩失败', detail: msg });
  }
}

function triggerBlackboardDrawer(conversationId: string | null): void {
  if (!conversationId) {
    showToast({ kind: 'info', title: '请先选择一个群组或对话' });
    return;
  }
  daemonStore.setActiveNav('chat');
  requestAnimationFrame(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="blackboard-trigger"]');
    if (btn) btn.click();
    else showToast({ kind: 'warning', title: '当前视图未挂载黑板入口' });
  });
}

export async function importAndOpenCandidate(candidate: ImportCandidateSummary): Promise<boolean> {
  try {
    const res = await daemonStore.importSession({
      source: candidate.source,
      externalId: candidate.externalId,
    });
    daemonStore.setActiveNav('chat');
    if (daemonStore.getState().activeConversationId !== res.conversation.id) {
      await daemonStore.selectConversation(res.conversation.id);
    }
    showToast({
      kind: 'success',
      title: '已导入并打开会话',
      detail: res.conversation.title || candidate.title,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导入会话失败';
    showToast({ kind: 'error', title: '导入会话失败', detail: msg });
    return false;
  }
}

export async function executePaletteEntry(
  entry: CommandPaletteEntry,
  opts: {
    activeConversationId: string | null;
    conversations: readonly ConversationRecord[];
    partners: readonly RegisteredPartnerRecord[];
    defaultCwd: string;
    jumpToHub?: boolean;
  },
): Promise<void> {
  if (entry.conversationId) {
    daemonStore.setActiveNav('chat');
    await daemonStore.selectConversation(entry.conversationId);
    return;
  }
  if (entry.partnerId) {
    if (opts.jumpToHub) {
      daemonStore.openPartnersAndCapabilitiesHub('partners');
      return;
    }
    const partner = opts.partners.find((p) => p.partnerId === entry.partnerId);
    if (partner) await activatePartnerGroup(partner, opts.conversations, opts.defaultCwd);
    return;
  }
  if (!entry.actionId) return;
  const hubTab = resolveHubTabForAction(entry.actionId);
  if (hubTab) {
    daemonStore.openPartnersAndCapabilitiesHub(hubTab);
    return;
  }
  if (entry.actionId === 'new-group') daemonStore.openNewCollaborationHome();
  else if (entry.actionId === 'open-blackboard') triggerBlackboardDrawer(opts.activeConversationId);
  else if (entry.actionId === 'compact-and-learn') await runCompactAndLearn(opts.activeConversationId);
}

function CommandPaletteHubButton({ onJump }: { onJump: () => void }) {
  return (
    <span
      role="button"
      tabIndex={-1}
      className="mbot-cmdk-item__hub-btn"
      onClick={(event) => {
        event.stopPropagation();
        onJump();
      }}
    >
      Hub
    </span>
  );
}

export function CommandPaletteRow({
  entry,
  index,
  isActive,
  isImporting,
  disabled,
  onHover,
  onSelect,
  onJumpPartnerHub,
}: {
  entry: CommandPaletteEntry;
  index: number;
  isActive: boolean;
  isImporting?: boolean;
  disabled?: boolean;
  onHover: () => void;
  onSelect: () => void;
  onJumpPartnerHub?: () => void;
}) {
  const Icon = getEntryIcon(entry);
  const badgeText = isImporting ? '导入中…' : entry.badge;
  return (
    <button
      type="button"
      role="option"
      aria-selected={isActive}
      aria-busy={isImporting || undefined}
      disabled={disabled}
      data-cmdk-index={index}
      className={isActive ? 'mbot-cmdk-item mbot-cmdk-item--active' : 'mbot-cmdk-item'}
      onMouseEnter={onHover}
      onClick={onSelect}
    >
      <span className="mbot-cmdk-item__icon" aria-hidden="true">
        <Icon size={15} strokeWidth={1.85} />
      </span>
      <span className="mbot-cmdk-item__content">
        <span className="mbot-cmdk-item__title-row">
          <span className="mbot-cmdk-item__title">{entry.title}</span>
          {badgeText ? <span className="mbot-cmdk-item__badge">{badgeText}</span> : null}
          {entry.sourceBadge ? <span className="mbot-cmdk-item__badge">{entry.sourceBadge}</span> : null}
        </span>
        {entry.subtitle ? <span className="mbot-cmdk-item__subtitle">{entry.subtitle}</span> : null}
      </span>
      {onJumpPartnerHub ? <CommandPaletteHubButton onJump={onJumpPartnerHub} /> : null}
      {entry.shortcut ? <kbd className="mbot-cmdk-kbd">{entry.shortcut}</kbd> : null}
    </button>
  );
}
