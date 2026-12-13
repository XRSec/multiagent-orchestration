/**
 * Purpose: Helper actions, FTS5 hit merging, and row components for CommandPaletteDialog.
 * Context: Keeps CommandPaletteDialog.tsx modular and <= 450 lines while unifying local palette entries with remote FTS5 hits.
 * Exports/Usage: Export SECTION_LABELS, EXTENDED_SECTION_LABELS, mergePaletteWithSearchHits, executePaletteEntry, and CommandPaletteRow.
 * Prerequisites: React 19, lucide-react, ../../api/importNormalizers.ts, ../../api/searchClient.ts, ../../store/daemonStore.ts.
 */
import {
  Bell, Bot, ClipboardList, Cpu, Clock, Download, FileText, History,
  Layers, MessageSquare, PanelRightOpen, Plus, Sparkles, Users, type LucideIcon,
} from 'lucide-react';
import { toImportCandidateSummary } from '../../api/importNormalizers.ts';
import { hasNonEmptySearchQuery, type SearchHit, type SearchHitKind } from '../../api/searchClient.ts';
import { showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { focusNextAttentionItem } from '../attention/index.ts';
import {
  isSoloGroupConversation, type ConversationRecord, type ImportCandidateSummary,
  type ImportScanResult, type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  resolveHubTabForAction, type CommandPaletteActionId, type CommandPaletteEntry,
  type CommandPaletteImportCandidate, type CommandPaletteSection,
} from './sidebarShortcutsModel.ts';

export type ExtendedPaletteSection = CommandPaletteSection | 'messages' | 'blackboard';

export interface ExtendedPaletteEntry extends Omit<CommandPaletteEntry, 'section'> {
  readonly section: ExtendedPaletteSection;
  readonly routePath?: string;
  readonly hitKind?: SearchHitKind;
}

export const SECTION_LABELS: Record<CommandPaletteSection, string> = {
  conversations: '对话与群组', partners: '智能体伙伴', imports: '可导入历史', actions: '快捷操作',
};

export const EXTENDED_SECTION_LABELS: Record<ExtendedPaletteSection, string> = {
  ...SECTION_LABELS, messages: '消息内容 (FTS5)', blackboard: '黑板与事务',
};

const ACTION_ICONS: Record<CommandPaletteActionId, LucideIcon> = {
  'new-group': Plus, 'open-blackboard': PanelRightOpen, 'compact-and-learn': Sparkles,
  'hub-partners': Users, 'hub-capabilities': Layers, 'hub-engines': Cpu, 'hub-routines': Clock, 'hub-imports': Download,
};

export const FOCUS_NEXT_ATTENTION_ENTRY_ID = 'action:focus-next-attention';

export function stripPaletteSearchPrefix(rawQuery: string): {
  mode: 'all' | 'actions' | 'partners' | 'conversations';
  query: string;
} {
  const trimmed = rawQuery.trim();
  if (trimmed.startsWith('>')) return { mode: 'actions', query: trimmed.slice(1).trim() };
  if (trimmed.startsWith('@')) return { mode: 'partners', query: trimmed.slice(1).trim() };
  if (trimmed.startsWith('#')) return { mode: 'conversations', query: trimmed.slice(1).trim() };
  return { mode: 'all', query: trimmed };
}

function hitToPaletteEntry(hit: SearchHit): ExtendedPaletteEntry {
  const section: ExtendedPaletteSection =
    hit.kind === 'conversation' ? 'conversations' : hit.kind === 'message' ? 'messages' : 'blackboard';
  const badge =
    hit.kind === 'conversation' ? (hit.archived ? '已归档' : '搜索命中')
      : hit.kind === 'message' ? '消息' : hit.kind === 'affair' ? '事务' : '黑板';
  return {
    id: `search:${hit.kind}:${hit.kind === 'conversation' ? hit.conversationId : hit.id}`,
    section,
    title: hit.title || (hit.kind === 'conversation' ? '未命名协作' : hit.kind === 'message' ? '对话消息' : '黑板记录'),
    subtitle: hit.snippet || undefined,
    badge,
    keywords: `${hit.title} ${hit.snippet}`,
    conversationId: hit.conversationId,
    routePath: hit.routePath,
    hitKind: hit.kind,
  };
}

export function mergePaletteWithSearchHits(
  localEntries: readonly CommandPaletteEntry[],
  remoteHits: readonly SearchHit[],
  rawQuery: string,
): ExtendedPaletteEntry[] {
  const parsed = stripPaletteSearchPrefix(rawQuery);
  if (parsed.mode === 'actions' || parsed.mode === 'partners' || !hasNonEmptySearchQuery(parsed.query) || remoteHits.length === 0) {
    return [...localEntries];
  }
  const seenConvIds = new Set(localEntries.filter((e) => e.section === 'conversations' && e.conversationId).map((e) => e.conversationId as string));
  const seenIds = new Set(localEntries.map((e) => e.id));
  const convHits: ExtendedPaletteEntry[] = [];
  const msgHits: ExtendedPaletteEntry[] = [];
  const bbHits: ExtendedPaletteEntry[] = [];
  for (const hit of remoteHits) {
    if (parsed.mode === 'conversations' && hit.kind !== 'conversation') continue;
    if (hit.kind === 'conversation') {
      if (seenConvIds.has(hit.conversationId)) continue;
      seenConvIds.add(hit.conversationId);
      convHits.push(hitToPaletteEntry(hit));
      continue;
    }
    const entry = hitToPaletteEntry(hit);
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    if (entry.section === 'messages') msgHits.push(entry);
    else bbHits.push(entry);
  }
  return [...localEntries, ...convHits, ...msgHits, ...bbHits];
}

export function buildAttentionPaletteEntry(summary: { readonly totalCount: number; readonly blockingCount: number }): CommandPaletteEntry {
  return {
    id: FOCUS_NEXT_ATTENTION_ENTRY_ID,
    section: 'actions',
    title: '跳转到下一条待处理事项 (Attention Inbox)',
    subtitle: summary.totalCount > 0 ? `当前 ${summary.blockingCount} 项阻塞 · 共 ${summary.totalCount} 项待处理` : '跳转到下一条待审批、异常或未读对话',
    badge: summary.totalCount > 0 ? String(summary.totalCount) : undefined,
    keywords: 'attention inbox next jump permission unread error 待处理 收件箱 审批 跳转',
    shortcut: '⌘⇧.',
  };
}

export function getEntryIcon(entry: ExtendedPaletteEntry): LucideIcon {
  if (entry.id === FOCUS_NEXT_ATTENTION_ENTRY_ID) return Bell;
  if (entry.section === 'conversations') return MessageSquare;
  if (entry.section === 'messages') return FileText;
  if (entry.section === 'blackboard') return ClipboardList;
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

async function activatePartnerGroup(partner: RegisteredPartnerRecord, conversations: readonly ConversationRecord[], defaultCwd: string): Promise<void> {
  const existing = conversations.find((c) => !c.archivedAt && !c.trashedAt && isSoloGroupConversation(c, partner.partnerId));
  if (existing) { daemonStore.setActiveNav('chat'); await daemonStore.selectConversation(existing.id); return; }
  if (daemonStore.getState().connectionStatus === 'offline') {
    daemonStore.openNewCollaborationHome();
    showToast({ kind: 'warning', title: 'Daemon 离线，已切换至新建协作页' });
    return;
  }
  try {
    await daemonStore.createConversation({
      kind: 'group', title: partner.name, cwd: defaultCwd.trim() || conversations[0]?.cwd || '.',
      members: [{ partnerId: partner.partnerId, harness: partner.defaultHarness, role: 'lead' }],
    });
    showToast({ kind: 'success', title: `已开启与「${partner.name}」的协作` });
  } catch (err) {
    showToast({ kind: 'error', title: '创建协作失败', detail: err instanceof Error ? err.message : '创建协作失败' });
  }
}

async function runCompactAndLearn(conversationId: string | null): Promise<void> {
  if (!conversationId) { showToast({ kind: 'info', title: '请先选择一个群组或对话' }); return; }
  try {
    const res = await daemonStore.compactBlackboard(conversationId);
    const archived = res.archivedCount ?? 0;
    showToast({ kind: 'success', title: '黑板已压缩整理', detail: archived > 0 ? `已归档 ${archived} 条历史事件` : '当前黑板已是最新精简状态' });
  } catch (err) {
    showToast({ kind: 'error', title: '黑板压缩失败', detail: err instanceof Error ? err.message : '压缩失败' });
  }
}

function triggerBlackboardDrawer(conversationId: string | null): void {
  if (!conversationId) { showToast({ kind: 'info', title: '请先选择一个群组或对话' }); return; }
  daemonStore.setActiveNav('chat');
  requestAnimationFrame(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="blackboard-trigger"]');
    if (btn) btn.click(); else showToast({ kind: 'warning', title: '当前视图未挂载黑板入口' });
  });
}

export async function importAndOpenCandidate(candidate: ImportCandidateSummary): Promise<boolean> {
  try {
    const res = await daemonStore.importSession({ source: candidate.source, externalId: candidate.externalId });
    daemonStore.setActiveNav('chat');
    if (daemonStore.getState().activeConversationId !== res.conversation.id) await daemonStore.selectConversation(res.conversation.id);
    showToast({ kind: 'success', title: '已导入并打开会话', detail: res.conversation.title || candidate.title });
    return true;
  } catch (err) {
    showToast({ kind: 'error', title: '导入会话失败', detail: err instanceof Error ? err.message : '导入会话失败' });
    return false;
  }
}

async function executeActionEntry(actionId: CommandPaletteActionId, activeConversationId: string | null): Promise<void> {
  const hubTab = resolveHubTabForAction(actionId);
  if (hubTab) { daemonStore.openPartnersAndCapabilitiesHub(hubTab); return; }
  if (actionId === 'new-group') daemonStore.openNewCollaborationHome();
  else if (actionId === 'open-blackboard') triggerBlackboardDrawer(activeConversationId);
  else if (actionId === 'compact-and-learn') await runCompactAndLearn(activeConversationId);
}

export async function executePaletteEntry(
  entry: ExtendedPaletteEntry,
  opts: { activeConversationId: string | null; conversations: readonly ConversationRecord[]; partners: readonly RegisteredPartnerRecord[]; defaultCwd: string; jumpToHub?: boolean },
): Promise<void> {
  if (entry.conversationId) { daemonStore.setActiveNav('chat'); await daemonStore.selectConversation(entry.conversationId); return; }
  if (entry.partnerId) {
    if (opts.jumpToHub) { daemonStore.openPartnersAndCapabilitiesHub('partners'); return; }
    const partner = opts.partners.find((p) => p.partnerId === entry.partnerId);
    if (partner) await activatePartnerGroup(partner, opts.conversations, opts.defaultCwd);
    return;
  }
  if (entry.id === FOCUS_NEXT_ATTENTION_ENTRY_ID) {
    if (!(await focusNextAttentionItem())) showToast({ kind: 'info', title: '暂无待处理事项' });
    return;
  }
  if (entry.actionId) await executeActionEntry(entry.actionId, opts.activeConversationId);
}

function CommandPaletteHubButton({ onJump }: { onJump: () => void }) {
  return (
    <span role="button" tabIndex={-1} className="mbot-cmdk-item__hub-btn" onClick={(e) => { e.stopPropagation(); onJump(); }}>
      Hub
    </span>
  );
}

export function CommandPaletteRow({
  entry, index, isActive, isImporting, disabled, onHover, onSelect, onJumpPartnerHub,
}: {
  entry: ExtendedPaletteEntry; index: number; isActive: boolean; isImporting?: boolean; disabled?: boolean;
  onHover: () => void; onSelect: () => void; onJumpPartnerHub?: () => void;
}) {
  const Icon = getEntryIcon(entry);
  const badgeText = isImporting ? '导入中…' : entry.badge;
  return (
    <button
      type="button" role="option" aria-selected={isActive} aria-busy={isImporting || undefined} disabled={disabled}
      data-cmdk-index={index} className={isActive ? 'mbot-cmdk-item mbot-cmdk-item--active' : 'mbot-cmdk-item'}
      onMouseEnter={onHover} onClick={onSelect}
    >
      <span className="mbot-cmdk-item__icon" aria-hidden="true"><Icon size={15} strokeWidth={1.85} /></span>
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
