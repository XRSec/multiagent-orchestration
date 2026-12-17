/**
 * Purpose: Deduplicated inline GroupWakeBar status pill strip for pure group-chat blackboard/peer wakes.
 * Context: Rendered above ComposerQueuePanel in multi-member group chats, hiding wakes already covered by queuedItemsByScope.
 * Exports/Usage: Export GroupWakeBar, GroupWakeBarProps, formatGroupWakeLabel, and filterDeduplicatedGroupWakes for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../types/index.ts, ./groupWakeBar.css.
 */
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { resolveQueuePartnerLabel } from '../../store/daemonStateHistory.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type ConversationQueueItem,
  type GroupWakeRecord,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import './groupWakeBar.css';

export interface GroupWakeBarProps {
  conversationId: string;
  threadId: string | null;
}

const EMPTY_WAKES: readonly GroupWakeRecord[] = [];
const EMPTY_QUEUE: readonly ConversationQueueItem[] = [];

export function formatGroupWakeLabel(
  wake: Pick<GroupWakeRecord, 'partnerId' | 'count'>,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const name = resolveQueuePartnerLabel(wake.partnerId, partners);
  return wake.count > 1
    ? i18n.t('composer:groupWake.pendingWithCount', { name, count: wake.count })
    : i18n.t('composer:groupWake.pending', { name });
}

export function filterDeduplicatedGroupWakes(
  wakes: readonly GroupWakeRecord[],
  queuedItems: readonly Pick<ConversationQueueItem, 'recipientId'>[] = [],
): GroupWakeRecord[] {
  if (wakes.length === 0) return [];
  if (queuedItems.length === 0) return [...wakes];
  const queuedPartnerIds = new Set(queuedItems.map((item) => item.recipientId).filter(Boolean));
  return wakes.filter((wake) => !queuedPartnerIds.has(wake.partnerId));
}

interface GroupWakePillActionsProps {
  hasPreview: boolean;
  expanded: boolean;
  busy: boolean;
  partnerId: string;
  onToggleExpand: () => void;
  onSteer: (partnerId: string) => void;
  onCancel: (partnerId: string) => void;
}

function GroupWakePillActions({
  hasPreview, expanded, busy, partnerId, onToggleExpand, onSteer, onCancel,
}: GroupWakePillActionsProps) {
  const { t } = useTranslation(['composer', 'common']);
  return (
    <div className="mbot-group-wake-actions">
      {hasPreview ? (
        <button
          type="button"
          className="mbot-group-wake-btn mbot-group-wake-btn--toggle"
          data-testid="group-wake-preview-toggle"
          aria-expanded={expanded}
          aria-label={expanded ? t('composer:groupWake.collapsePreviewAria') : t('composer:groupWake.expandPreviewAria')}
          onClick={onToggleExpand}
        >
          {expanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
          <span>{expanded ? t('composer:queuePanel.collapse') : t('composer:groupWake.expandPreview')}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="mbot-group-wake-btn mbot-group-wake-btn--steer"
        data-testid="group-wake-steer-btn"
        disabled={busy}
        onClick={() => onSteer(partnerId)}
      >
        {t('composer:groupWake.steerNow')}
      </button>
      <button
        type="button"
        className="mbot-group-wake-btn mbot-group-wake-btn--cancel"
        data-testid="group-wake-cancel-btn"
        disabled={busy}
        onClick={() => onCancel(partnerId)}
      >
        {t('common:cancel')}
      </button>
    </div>
  );
}

interface GroupWakePillProps {
  wake: GroupWakeRecord;
  partners: readonly RegisteredPartnerRecord[];
  busy: boolean;
  onSteer: (partnerId: string) => void;
  onCancel: (partnerId: string) => void;
}

function GroupWakePill({ wake, partners, busy, onSteer, onCancel }: GroupWakePillProps) {
  const [expanded, setExpanded] = useState(false);
  const label = formatGroupWakeLabel(wake, partners);
  const preview = wake.latestContentPreview.trim();
  const showPreview = expanded && preview.length > 0;
  const pillClass = showPreview ? 'mbot-group-wake-pill mbot-group-wake-pill--expanded' : 'mbot-group-wake-pill';

  return (
    <div className={pillClass} data-testid="group-wake-pill" data-partner-id={wake.partnerId}>
      <div className="mbot-group-wake-row">
        <span className="mbot-group-wake-label" title={preview || label}>{label}</span>
        <GroupWakePillActions
          hasPreview={preview.length > 0}
          expanded={showPreview}
          busy={busy}
          partnerId={wake.partnerId}
          onToggleExpand={() => setExpanded((prev) => !prev)}
          onSteer={onSteer}
          onCancel={onCancel}
        />
      </div>
      {showPreview ? (
        <div className="mbot-group-wake-preview" data-testid="group-wake-preview-body">
          {preview}
        </div>
      ) : null}
    </div>
  );
}

function useGroupWakeActions(conversationId: string, threadId: string | null) {
  const [busyByPartner, setBusyByPartner] = useState<Record<string, boolean>>({});
  const runAction = useCallback(async (partnerId: string, task: () => Promise<unknown>) => {
    setBusyByPartner((prev) => ({ ...prev, [partnerId]: true }));
    try {
      await task();
    } catch {
      // Store/SSE handles error recovery; release lock so user can retry or cancel.
    } finally {
      setBusyByPartner((prev) => {
        if (!prev[partnerId]) return prev;
        const next = { ...prev };
        delete next[partnerId];
        return next;
      });
    }
  }, []);

  const handleSteer = useCallback((partnerId: string) => {
    void runAction(partnerId, () => daemonStore.steerGroupWake(conversationId, partnerId, threadId));
  }, [conversationId, threadId, runAction]);

  const handleCancel = useCallback((partnerId: string) => {
    void runAction(partnerId, () => daemonStore.cancelGroupWake(conversationId, partnerId, threadId));
  }, [conversationId, threadId, runAction]);

  return { busyByPartner, handleSteer, handleCancel };
}

export function GroupWakeBar({ conversationId, threadId }: GroupWakeBarProps) {
  useTranslation('composer');
  const scopeKey = toScopeKey(conversationId, threadId);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  const wakes = useDaemonStore((s) => s.groupWakesByScope[scopeKey] ?? EMPTY_WAKES);
  const queuedItems = useDaemonStore((s) => s.queuedItemsByScope[scopeKey] ?? EMPTY_QUEUE);
  const partners = useDaemonStore((s) => s.partners);
  const { busyByPartner, handleSteer, handleCancel } = useGroupWakeActions(conversationId, threadId);
  const visibleWakes = useMemo(() => filterDeduplicatedGroupWakes(wakes, queuedItems), [wakes, queuedItems]);

  if (!isTrueMultiMemberGroupChat(conversation) || visibleWakes.length === 0) return null;

  return (
    <div className="mbot-group-wake-bar" role="status" aria-live="polite" data-testid="group-wake-bar">
      {visibleWakes.map((wake) => (
        <GroupWakePill
          key={wake.partnerId}
          wake={wake}
          partners={partners}
          busy={Boolean(busyByPartner[wake.partnerId])}
          onSteer={handleSteer}
          onCancel={handleCancel}
        />
      ))}
    </div>
  );
}
