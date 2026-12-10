/**
 * Purpose: Slim Paseo/Cindy-style pending outbound tray docked above ComposerBar for dispatching and failed messages.
 * Context: Displays 0ms-cleared messages awaiting pre-flight dispatch or manual retry/edit/dismiss on failure.
 * Exports/Usage: Export PendingOutboundTray and PendingOutboundTrayProps for ComposerBar.tsx and SSR tests.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../store/pendingOutboundStore.ts, ./pendingOutboundTray.css.
 */
import { useCallback } from 'react';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  removePendingOutbound,
  retryPendingOutbound,
  usePendingOutboundItems,
  type PendingOutboundItem,
} from '../../store/pendingOutboundStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { requestComposerFocus } from './composerFocusBus.ts';
import './pendingOutboundTray.css';

export interface PendingOutboundTrayProps {
  conversationId: string;
  threadId?: string | null;
  compact?: boolean;
  itemsOverride?: readonly PendingOutboundItem[];
}

interface PendingOutboundRowProps {
  item: PendingOutboundItem;
  onRetry: (item: PendingOutboundItem) => void;
  onEdit: (item: PendingOutboundItem) => void;
  onDismiss: (item: PendingOutboundItem) => void;
}

function resolvePreviewText(item: PendingOutboundItem): string {
  const trimmed = item.displayText.trim();
  if (trimmed.length > 0) return trimmed;
  return item.attachmentCount > 0 ? '[图片消息]' : '';
}

function PendingFailedActions({ item, onRetry, onEdit, onDismiss }: PendingOutboundRowProps) {
  return (
    <div className="mbot-pending-row__actions">
      <button type="button" className="mbot-pending-btn mbot-pending-btn--retry" data-testid="pending-retry-btn" onClick={() => onRetry(item)}>
        重试
      </button>
      <button type="button" className="mbot-pending-btn mbot-pending-btn--edit" data-testid="pending-edit-btn" onClick={() => onEdit(item)}>
        编辑
      </button>
      <button type="button" className="mbot-pending-btn mbot-pending-btn--dismiss" data-testid="pending-dismiss-btn" onClick={() => onDismiss(item)}>
        移除
      </button>
    </div>
  );
}

function PendingOutboundRow({ item, onRetry, onEdit, onDismiss }: PendingOutboundRowProps) {
  const preview = resolvePreviewText(item);
  const isFailed = item.status === 'failed';
  const rowClass = isFailed ? 'mbot-pending-row mbot-pending-row--failed' : 'mbot-pending-row';

  return (
    <div className={rowClass} role="listitem" data-testid="pending-outbound-row" data-client-msg-id={item.clientMsgId} data-status={item.status}>
      <div className="mbot-pending-row__main">
        {isFailed ? (
          <span className="mbot-pending-row__badge mbot-pending-row__badge--failed">发送失败</span>
        ) : (
          <>
            <span className="mbot-pending-row__spinner" aria-hidden="true" />
            <span className="mbot-pending-row__badge mbot-pending-row__badge--dispatching">待发 · 派发中</span>
          </>
        )}
        <span className="mbot-pending-row__preview" title={preview}>{preview}</span>
        {item.attachmentCount > 0 ? <span className="mbot-pending-row__attach">{item.attachmentCount} 张图片</span> : null}
        {isFailed && item.errorMessage ? (
          <span className="mbot-pending-row__error" title={item.errorMessage}>{item.errorMessage}</span>
        ) : null}
      </div>
      {isFailed ? <PendingFailedActions item={item} onRetry={onRetry} onEdit={onEdit} onDismiss={onDismiss} /> : null}
    </div>
  );
}

export function PendingOutboundTray({ conversationId, threadId = null, compact = false, itemsOverride }: PendingOutboundTrayProps) {
  const normalizedThreadId = threadId ?? null;
  const scopeKey = toScopeKey(conversationId, normalizedThreadId);
  const storeItems = usePendingOutboundItems(scopeKey);
  const items = itemsOverride ?? storeItems;

  const handleRetry = useCallback((item: PendingOutboundItem) => {
    void retryPendingOutbound(scopeKey, item.clientMsgId, (p) => daemonStore.sendMessage(p));
  }, [scopeKey]);

  const handleEdit = useCallback((item: PendingOutboundItem) => {
    const removed = removePendingOutbound(scopeKey, item.clientMsgId);
    if (!removed) return;
    daemonStore.setDraft(conversationId, normalizedThreadId, removed.rawDraft || removed.payload.content);
    requestComposerFocus(scopeKey);
  }, [scopeKey, conversationId, normalizedThreadId]);

  const handleDismiss = useCallback((item: PendingOutboundItem) => {
    removePendingOutbound(scopeKey, item.clientMsgId);
  }, [scopeKey]);

  if (items.length === 0) return null;

  const trayClass = compact ? 'mbot-pending-tray mbot-pending-tray--compact' : 'mbot-pending-tray';
  return (
    <section className={trayClass} data-testid="pending-outbound-tray" role="status" aria-live="polite" aria-label="待发送消息">
      <div className="mbot-pending-tray__list" role="list">
        {items.map((item) => (
          <PendingOutboundRow key={item.clientMsgId} item={item} onRetry={handleRetry} onEdit={handleEdit} onDismiss={handleDismiss} />
        ))}
      </div>
    </section>
  );
}
