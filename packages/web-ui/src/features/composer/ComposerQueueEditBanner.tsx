/**
 * Purpose: Slim calm context banner inside ComposerBar when editing a queued message via the main composer input.
 * Context: Shows active editing state, optional group recipient badge, and pull-back-to-draft / cancel / save controls.
 * Exports/Usage: Export ComposerQueueEditBanner and ComposerQueueEditBannerProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./queueEditStore.ts.
 */
import { Check, CornerDownLeft } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { resolveQueuePartnerLabel } from '../../store/daemonStateHistory.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ActiveQueueEditTarget } from './queueEditStore.ts';
import './composerQueue.css';

export interface ComposerQueueEditBannerProps {
  target: ActiveQueueEditTarget;
  canSave: boolean;
  busy: boolean;
  onPullToDraft: () => void;
  onCancel: () => void;
  onSave: () => void;
}

function QueueEditBannerActions({
  canSave,
  busy,
  onPullToDraft,
  onCancel,
  onSave,
}: Pick<ComposerQueueEditBannerProps, 'canSave' | 'busy' | 'onPullToDraft' | 'onCancel' | 'onSave'>) {
  return (
    <div className="mbot-queue-edit-banner__actions">
      <Button variant="ghost" size="xs" disabled={busy} title="取消排队并将当前内容保留在输入框作为普通草稿" onClick={onPullToDraft}>
        <CornerDownLeft size={12} aria-hidden="true" />
        <span>退回普通草稿</span>
      </Button>
      <Button variant="ghost" size="xs" disabled={busy} title="放弃编辑并恢复原草稿 (Esc)" onClick={onCancel}>
        <span>取消</span>
      </Button>
      <Button
        variant="primary"
        size="xs"
        className="mbot-queue-edit-banner__save"
        loading={busy}
        disabled={!canSave || busy}
        title="保存修改到排队消息 (Enter)"
        onClick={onSave}
      >
        {!busy ? <Check size={12} aria-hidden="true" /> : null}
        <span>保存</span>
      </Button>
    </div>
  );
}

export function ComposerQueueEditBanner(p: ComposerQueueEditBannerProps) {
  const isGroupChat = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === p.target.conversationId)?.kind === 'group',
  );
  const partners = useDaemonStore((s) => s.partners);
  const partnerLabel = isGroupChat ? resolveQueuePartnerLabel(p.target.recipientId, partners) : null;

  return (
    <div className="mbot-queue-edit-banner" role="region" aria-label="正在编辑排队消息" data-testid="composer-queue-edit-banner">
      <div className="mbot-queue-edit-banner__info">
        <span className="mbot-queue-edit-banner__dot" aria-hidden="true" />
        <span className="mbot-queue-edit-banner__label">正在编辑排队消息</span>
        {partnerLabel ? <Badge tone="info" size="xs" mono>@{partnerLabel}</Badge> : null}
      </div>
      <QueueEditBannerActions
        canSave={p.canSave}
        busy={p.busy}
        onPullToDraft={p.onPullToDraft}
        onCancel={p.onCancel}
        onSave={p.onSave}
      />
    </div>
  );
}
