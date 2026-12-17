/**
 * Purpose: Helper actions, FTS5 hit merging, and row components for CommandPaletteDialog.
 * Context: Keeps CommandPaletteDialog.tsx modular and <= 450 lines while unifying local palette entries with remote FTS5 hits.
 * Exports/Usage: Export SECTION_LABELS, EXTENDED_SECTION_LABELS, mergePaletteWithSearchHits, executePaletteEntry, and CommandPaletteRow.
 * Prerequisites: React 19, lucide-react, ../../api/importNormalizers.ts, ../../api/searchClient.ts, ../../store/daemonStore.ts.
 */
import { useTranslation } from 'react-i18next';
import {
  Bell, Bot, ClipboardList, Cpu, Clock, Download, FileText, History,
  Layers, MessageSquare, PanelRightOpen, Plus, Sparkles, Users, type LucideIcon,
} from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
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
  get conversations() { return i18n.t('sidebar:cmdk.sections.conversations'); },
  get partners() { return i18n.t('sidebar:cmdk.sections.partners'); },
  get imports() { return i18n.t('sidebar:cmdk.sections.imports'); },
  get actions() { return i18n.t('sidebar:cmdk.sections.actions'); },
};

export const EXTENDED_SECTION_LABELS: Record<ExtendedPaletteSection, string> = {
  get conversations() { return i18n.t('sidebar:cmdk.sections.conversations'); },
  get partners() { return i18n.t('sidebar:cmdk.sections.partners'); },
  get imports() { return i18n.t('sidebar:cmdk.sections.imports'); },
  get actions() { return i18n.t('sidebar:cmdk.sections.actions'); },
  get messages() { return i18n.t('sidebar:cmdk.sections.messages'); },
  get blackboard() { return i18n.t('sidebar:cmdk.sections.blackboard'); },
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
    hit.kind === 'conversation' ? i18n.t(hit.archived ? 'sidebar:shortcuts.badgeArchived' : 'sidebar:cmdk.badgeSearchHit')
      : hit.kind === 'message' ? i18n.t('sidebar:cmdk.badgeMessage') : hit.kind === 'affair' ? i18n.t('sidebar:cmdk.badgeAffair') : i18n.t('sidebar:cmdk.badgeBlackboard');
  return {
    id: `search:${hit.kind}:${hit.kind === 'conversation' ? hit.conversationId : hit.id}`,
    section,
    title: hit.title || i18n.t(hit.kind === 'conversation' ? 'sidebar:shortcuts.untitledCollaboration' : hit.kind === 'message' ? 'sidebar:cmdk.fallbackMessageTitle' : 'sidebar:cmdk.fallbackBlackboardTitle'),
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
    title: i18n.t('sidebar:cmdk.attentionTitle'),
    subtitle: summary.totalCount > 0 ? i18n.t('sidebar:cmdk.attentionSubActive', { blocking: summary.blockingCount, total: summary.totalCount }) : i18n.t('sidebar:cmdk.attentionSubEmpty'),
    badge: summary.totalCount > 0 ? String(summary.totalCount) : undefined,
    keywords: i18n.t('sidebar:cmdk.attentionKeywords'),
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
    showToast({ kind: 'warning', title: i18n.t('sidebar:cmdk.daemonOfflineToast') });
    return;
  }
  try {
    await daemonStore.createConversation({
      kind: 'group', title: partner.name, cwd: defaultCwd.trim() || conversations[0]?.cwd || '.',
      members: [{ partnerId: partner.partnerId, harness: partner.defaultHarness, role: 'lead' }],
    });
    showToast({ kind: 'success', title: i18n.t('sidebar:cmdk.startedCollabToast', { name: partner.name }) });
  } catch (err) {
    showToast({ kind: 'error', title: i18n.t('sidebar:cmdk.createCollabFailed'), detail: err instanceof Error ? err.message : i18n.t('sidebar:cmdk.createCollabFailed') });
  }
}

async function runCompactAndLearn(conversationId: string | null): Promise<void> {
  if (!conversationId) { showToast({ kind: 'info', title: i18n.t('sidebar:cmdk.selectConvPrompt') }); return; }
  try {
    const res = await daemonStore.compactBlackboard(conversationId);
    const archived = res.archivedCount ?? 0;
    showToast({ kind: 'success', title: i18n.t('sidebar:cmdk.blackboardCompacted'), detail: archived > 0 ? i18n.t('sidebar:cmdk.blackboardArchivedCount', { count: archived }) : i18n.t('sidebar:cmdk.blackboardUpToDate') });
  } catch (err) {
    showToast({ kind: 'error', title: i18n.t('sidebar:cmdk.blackboardCompactFailed'), detail: err instanceof Error ? err.message : i18n.t('sidebar:cmdk.compactFailedFallback') });
  }
}

function triggerBlackboardDrawer(conversationId: string | null): void {
  if (!conversationId) { showToast({ kind: 'info', title: i18n.t('sidebar:cmdk.selectConvPrompt') }); return; }
  daemonStore.setActiveNav('chat');
  requestAnimationFrame(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="blackboard-trigger"]');
    if (btn) btn.click(); else showToast({ kind: 'warning', title: i18n.t('sidebar:cmdk.blackboardUnavailable') });
  });
}

export async function importAndOpenCandidate(candidate: ImportCandidateSummary): Promise<boolean> {
  try {
    const res = await daemonStore.importSession({ source: candidate.source, externalId: candidate.externalId });
    daemonStore.setActiveNav('chat');
    if (daemonStore.getState().activeConversationId !== res.conversation.id) await daemonStore.selectConversation(res.conversation.id);
    showToast({ kind: 'success', title: i18n.t('sidebar:cmdk.importedAndOpened'), detail: res.conversation.title || candidate.title });
    return true;
  } catch (err) {
    showToast({ kind: 'error', title: i18n.t('sidebar:cmdk.importFailed'), detail: err instanceof Error ? err.message : i18n.t('sidebar:cmdk.importFailed') });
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
    if (!(await focusNextAttentionItem())) showToast({ kind: 'info', title: i18n.t('sidebar:cmdk.noAttentionItems') });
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
  const { t } = useTranslation('sidebar');
  const Icon = getEntryIcon(entry);
  const badgeText = isImporting ? t('cmdk.importingBadge') : entry.badge;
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
