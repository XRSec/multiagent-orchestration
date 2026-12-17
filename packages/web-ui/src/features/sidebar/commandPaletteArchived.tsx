/**
 * Purpose: Paseo #13053 Archived conversations tab view and pure filter/restore helpers for CommandPaletteDialog.
 * Context: Enables browsing, filtering, viewing, and one-click restoring archived conversations directly from Cmd+K.
 * Exports/Usage: Export filterArchivedConversations, formatArchivedTimestamp, restoreArchivedConversation, and CommandPaletteArchivedList.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./sidebarShortcutsModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { Archive, ExternalLink, RotateCcw } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { isHiddenSourceSessionConversation } from './sidebarShortcutsModel.ts';

const foldText = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function filterArchivedConversations(
  conversations: readonly ConversationRecord[],
  rawQuery: string,
  partners: readonly RegisteredPartnerRecord[] = [],
): ConversationRecord[] {
  const partnerNames = new Map(partners.map((p) => [p.partnerId, p.name]));
  const trimmed = rawQuery.trim();
  const body = trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
  const terms = body ? foldText(body).split(/\s+/).filter(Boolean) : [];
  const archived = conversations
    .filter((c) => !c.trashedAt && Boolean(c.archivedAt) && !isHiddenSourceSessionConversation(c))
    .slice()
    .sort((a, b) => (Date.parse(b.archivedAt || b.updatedAt) || 0) - (Date.parse(a.archivedAt || a.updatedAt) || 0));
  if (terms.length === 0) return archived;
  return archived.filter((conv) => {
    const memberLabels = conv.members.map((m) => partnerNames.get(m.partnerId) ?? m.partnerId).join(' ');
    const haystack = foldText(`${conv.title} ${conv.cwd} ${conv.id} ${memberLabels}`);
    return terms.every((term) => haystack.includes(term));
  });
}

export function formatArchivedTimestamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function restoreArchivedConversation(conversationId: string, openAfter = false): Promise<boolean> {
  try {
    await daemonStore.setConversationArchived(conversationId, false);
    if (openAfter) {
      daemonStore.setActiveNav('chat');
      await daemonStore.selectConversation(conversationId);
    }
    showToast({ kind: 'success', title: i18n.t(openAfter ? 'sidebar:cmdk.restoredAndOpened' : 'sidebar:cmdk.restored') });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : i18n.t('sidebar:cmdk.restoreArchivedFailed');
    showToast({ kind: 'error', title: i18n.t('sidebar:cmdk.restoreArchivedFailed'), detail: msg });
    return false;
  }
}

const ARCHIVED_ACTION_BTN_STYLE = {
  display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '3px 8px',
  border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-full)',
  backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)',
  fontSize: '11px', cursor: 'pointer', flexShrink: 0,
} as const;

interface ArchivedRowProps {
  conv: ConversationRecord;
  index: number;
  isActive: boolean;
  busy: boolean;
  partnerNames: ReadonlyMap<string, string>;
  onHover: () => void;
  onView: () => void;
  onRestore: () => void;
}

function ArchivedConversationRow({ conv, index, isActive, busy, partnerNames, onHover, onView, onRestore }: ArchivedRowProps) {
  const { t } = useTranslation('sidebar');
  const members = conv.members.map((m) => partnerNames.get(m.partnerId) ?? m.partnerId).join(' · ');
  const subtitle = [members, conv.cwd, formatArchivedTimestamp(conv.archivedAt || conv.updatedAt)].filter(Boolean).join(' · ');
  return (
    <div
      role="option" aria-selected={isActive} data-cmdk-index={index} data-testid={`cmdk-archived-row-${conv.id}`}
      className={isActive ? 'mbot-cmdk-item mbot-cmdk-item--active' : 'mbot-cmdk-item'}
      onMouseEnter={onHover} onClick={onView}
    >
      <span className="mbot-cmdk-item__icon" aria-hidden="true"><Archive size={15} strokeWidth={1.85} /></span>
      <span className="mbot-cmdk-item__content">
        <span className="mbot-cmdk-item__title-row">
          <span className="mbot-cmdk-item__title">{conv.title || t('shortcuts.untitledCollaboration')}</span>
          <span className="mbot-cmdk-item__badge">{t('shortcuts.badgeArchived')}</span>
        </span>
        {subtitle ? <span className="mbot-cmdk-item__subtitle">{subtitle}</span> : null}
      </span>
      <button
        type="button" style={ARCHIVED_ACTION_BTN_STYLE} disabled={busy}
        data-testid={`cmdk-archived-view-${conv.id}`} aria-label={t('cmdk.viewArchivedAria', { label: conv.title || conv.id })}
        onClick={(e) => { e.stopPropagation(); onView(); }}
      >
        <ExternalLink size={11} aria-hidden="true" /><span>{t('cmdk.viewBtn')}</span>
      </button>
      <button
        type="button" style={ARCHIVED_ACTION_BTN_STYLE} disabled={busy}
        data-testid={`cmdk-archived-restore-${conv.id}`} aria-label={t('cmdk.restoreArchivedAria', { label: conv.title || conv.id })}
        onClick={(e) => { e.stopPropagation(); onRestore(); }}
      >
        <RotateCcw size={11} aria-hidden="true" /><span>{t(busy ? 'cmdk.restoringBtn' : 'cmdk.restoreBtn')}</span>
      </button>
    </div>
  );
}

export function CommandPaletteArchivedList({
  listRef, conversations, partners, activeIndex, busyId, hasQuery, onHover, onView, onRestore,
}: {
  listRef: React.RefObject<HTMLDivElement | null>;
  conversations: readonly ConversationRecord[];
  partners: readonly RegisteredPartnerRecord[];
  activeIndex: number;
  busyId: string | null;
  hasQuery: boolean;
  onHover: (index: number) => void;
  onView: (conversationId: string) => void;
  onRestore: (conversationId: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const partnerNames = new Map(partners.map((p) => [p.partnerId, p.name]));
  if (conversations.length === 0) {
    return (
      <div ref={listRef} className="mbot-cmdk-list" role="listbox" data-testid="cmdk-archived-empty">
        <div className="mbot-cmdk-empty">{t(hasQuery ? 'cmdk.noMatchingArchived' : 'cmdk.noArchived')}</div>
      </div>
    );
  }
  return (
    <div ref={listRef} className="mbot-cmdk-list" role="listbox" data-testid="cmdk-archived-list">
      <div className="mbot-cmdk-section">{t('cmdk.archivedSectionHeader', { count: conversations.length })}</div>
      {conversations.map((conv, index) => (
        <ArchivedConversationRow
          key={conv.id} conv={conv} index={index} isActive={index === activeIndex}
          busy={busyId === conv.id} partnerNames={partnerNames}
          onHover={() => onHover(index)} onView={() => onView(conv.id)} onRestore={() => onRestore(conv.id)}
        />
      ))}
    </div>
  );
}
