/**
 * Purpose: Minimal inline GroupWakeBar status pill strip for coalesced group-chat blackboard wakes.
 * Context: Rendered above ComposerBar only in true multi-member group chats instead of ComposerQueuePanel.
 * Exports/Usage: Export GroupWakeBar, GroupWakeBarProps, and formatGroupWakeLabel for ComposerBar.tsx.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../types/index.ts, ./groupWakeBar.css.
 */
import { useCallback, useState } from 'react';
import { resolveQueuePartnerLabel } from '../../store/daemonStateHistory.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type GroupWakeRecord,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import './groupWakeBar.css';

export interface GroupWakeBarProps {
  conversationId: string;
  threadId: string | null;
}

const EMPTY_WAKES: readonly GroupWakeRecord[] = [];

export function formatGroupWakeLabel(
  wake: Pick<GroupWakeRecord, 'partnerId' | 'count'>,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const partnerName = resolveQueuePartnerLabel(wake.partnerId, partners);
  const countSuffix = wake.count > 1 ? ` (${wake.count}条)` : '';
  return `⏳ ${partnerName} 有新消息待同步${countSuffix}`;
}

interface GroupWakePillProps {
  wake: GroupWakeRecord;
  partners: readonly RegisteredPartnerRecord[];
  busy: boolean;
  onSteer: (partnerId: string) => void;
  onCancel: (partnerId: string) => void;
}

function GroupWakePill({ wake, partners, busy, onSteer, onCancel }: GroupWakePillProps) {
  const label = formatGroupWakeLabel(wake, partners);
  const preview = wake.latestContentPreview.trim();
  return (
    <div
      className="mbot-group-wake-pill"
      data-testid="group-wake-pill"
      data-partner-id={wake.partnerId}
    >
      <span className="mbot-group-wake-label" title={preview || label}>
        {label}
      </span>
      <div className="mbot-group-wake-actions">
        <button
          type="button"
          className="mbot-group-wake-btn mbot-group-wake-btn--steer"
          data-testid="group-wake-steer-btn"
          disabled={busy}
          onClick={() => onSteer(wake.partnerId)}
        >
          立即引导
        </button>
        <button
          type="button"
          className="mbot-group-wake-btn mbot-group-wake-btn--cancel"
          data-testid="group-wake-cancel-btn"
          disabled={busy}
          onClick={() => onCancel(wake.partnerId)}
        >
          取消
        </button>
      </div>
    </div>
  );
}

export function GroupWakeBar({ conversationId, threadId }: GroupWakeBarProps) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  const wakes = useDaemonStore((s) => s.groupWakesByScope[scopeKey] ?? EMPTY_WAKES);
  const partners = useDaemonStore((s) => s.partners);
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

  if (!isTrueMultiMemberGroupChat(conversation) || wakes.length === 0) return null;

  return (
    <div className="mbot-group-wake-bar" role="status" aria-live="polite" data-testid="group-wake-bar">
      {wakes.map((wake) => (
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
