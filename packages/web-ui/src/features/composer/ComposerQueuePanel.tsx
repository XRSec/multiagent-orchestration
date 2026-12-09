/**
 * Purpose: Interactive queued-messages control tray seamlessly docked above ComposerBar.
 * Context: Delegates editing to the main ComposerBar input via queueEditStore while providing Steer, reorder, and delete actions.
 * Exports/Usage: Export ComposerQueuePanel and ComposerQueuePanelProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./queueEditStore.ts.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUp, ChevronDown, ChevronUp, Pencil, X } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import {
  computeQueueMoveTargetIndex,
  formatQueuePreviewText,
  getQueueMoveBounds,
  resolveQueuePartnerLabel,
  sortQueueItems,
} from '../../store/daemonStateHistory.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type ConversationQueueItem,
  type ConversationRecord,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  cancelQueueItemEdit,
  reconcileQueueEditWithItems,
  startQueueItemEdit,
  useQueueEditTarget,
} from './queueEditStore.ts';
import './composerQueue.css';

export interface ComposerQueuePanelProps {
  conversationId: string;
  threadId?: string | null;
  compact?: boolean;
}

const EMPTY_QUEUE: readonly ConversationQueueItem[] = [];

function QueueActionIconBtn({
  title, label, disabled, onClick, icon,
}: {
  title: string;
  label: string;
  disabled: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <Button variant="ghost" size="xs" iconOnly disabled={disabled} title={title} aria-label={label} onClick={onClick}>
      {icon}
    </Button>
  );
}

interface QueueItemRowActionsProps {
  busy: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onPromote: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onStartEdit: () => void;
  onDelete: () => void;
}

function QueueItemRowActions(p: QueueItemRowActionsProps) {
  return (
    <div className="mbot-queue-item__actions">
      <Button variant="ghost" size="xs" disabled={p.busy} title="立即引导 / Steer 插入当前执行" aria-label="立即引导发送" onClick={p.onPromote}>
        <ArrowUp size={12} aria-hidden="true" />
        <span>引导</span>
      </Button>
      <QueueActionIconBtn title="上移" label="上移排队消息" disabled={p.busy || !p.canMoveUp} onClick={p.onMoveUp} icon={<ChevronUp size={12} />} />
      <QueueActionIconBtn title="下移" label="下移排队消息" disabled={p.busy || !p.canMoveDown} onClick={p.onMoveDown} icon={<ChevronDown size={12} />} />
      <QueueActionIconBtn title="在主输入框中编辑" label="编辑排队消息" disabled={p.busy} onClick={p.onStartEdit} icon={<Pencil size={12} />} />
      <QueueActionIconBtn title="取消并移除" label="删除排队消息" disabled={p.busy} onClick={p.onDelete} icon={<X size={12} />} />
    </div>
  );
}

interface QueueItemRowProps {
  index: number;
  item: ConversationQueueItem;
  allItems: readonly ConversationQueueItem[];
  isGroupChat: boolean;
  partners: readonly RegisteredPartnerRecord[];
  isEditing: boolean;
  isBusy: boolean;
  onStartEdit: (item: ConversationQueueItem) => void;
  onCancelEdit: () => void;
  onPromote: (item: ConversationQueueItem) => void;
  onMove: (item: ConversationQueueItem, direction: 'up' | 'down') => void;
  onDelete: (item: ConversationQueueItem) => void;
}

function QueueItemRow(p: QueueItemRowProps) {
  const bounds = getQueueMoveBounds(p.allItems, p.item.messageId, p.item.recipientId);
  const partnerLabel = resolveQueuePartnerLabel(p.item.recipientId, p.partners);
  const rowClass = p.isEditing ? 'mbot-queue-item mbot-queue-item--editing' : 'mbot-queue-item';
  return (
    <div className={rowClass} role="listitem" data-message-id={p.item.messageId}>
      <div className="mbot-queue-item__main">
        <div className="mbot-queue-item__body">
          <span className="mbot-queue-item__index" aria-hidden="true">{p.index + 1}</span>
          {p.isGroupChat ? <Badge tone="info" size="xs" mono>@{partnerLabel}</Badge> : null}
          {p.item.deliveryMode === 'steer' ? <Badge tone="thinking" size="xs" mono>Steer</Badge> : null}
          <span className="mbot-queue-item__preview" title={p.item.text}>{formatQueuePreviewText(p.item.text)}</span>
        </div>
        {p.isEditing ? (
          <div className="mbot-queue-item__editing-controls">
            <span className="mbot-queue-item__editing-pill">编辑中</span>
            <Button variant="ghost" size="xs" disabled={p.isBusy} title="取消编辑并恢复原草稿" onClick={p.onCancelEdit}>
              取消
            </Button>
          </div>
        ) : (
          <QueueItemRowActions
            busy={p.isBusy}
            canMoveUp={bounds.canMoveUp}
            canMoveDown={bounds.canMoveDown}
            onPromote={() => p.onPromote(p.item)}
            onMoveUp={() => p.onMove(p.item, 'up')}
            onMoveDown={() => p.onMove(p.item, 'down')}
            onStartEdit={() => p.onStartEdit(p.item)}
            onDelete={() => p.onDelete(p.item)}
          />
        )}
      </div>
    </div>
  );
}

type RunMutationFn = (messageId: string, task: () => Promise<void>, fallbackMsg: string) => Promise<void>;

function useQueueOrderAndDeleteActions(params: {
  conversationId: string;
  threadId: string | null;
  scopeKey: string;
  items: readonly ConversationQueueItem[];
  editingMessageId: string | null;
  runMutation: RunMutationFn;
}) {
  const { conversationId, threadId, scopeKey, items, editingMessageId, runMutation } = params;
  const handlePromote = useCallback((item: ConversationQueueItem) => {
    void runMutation(item.messageId, async () => {
      await daemonStore.promoteQueuedMessage(conversationId, item.messageId, { recipientId: item.recipientId, threadId });
    }, '立即引导发送失败');
  }, [conversationId, threadId, runMutation]);

  const handleMove = useCallback((item: ConversationQueueItem, direction: 'up' | 'down') => {
    const newIndex = computeQueueMoveTargetIndex(items, item.messageId, item.recipientId, direction);
    if (newIndex === null) return;
    void runMutation(item.messageId, async () => {
      await daemonStore.moveQueuedMessage(conversationId, item.messageId, { recipientId: item.recipientId, newIndex, threadId });
    }, '调整队列顺序失败');
  }, [conversationId, threadId, items, runMutation]);

  const handleDelete = useCallback((item: ConversationQueueItem) => {
    void runMutation(item.messageId, async () => {
      await daemonStore.cancelQueuedMessage(conversationId, item.messageId, { recipientId: item.recipientId, threadId });
      if (editingMessageId === item.messageId) cancelQueueItemEdit(scopeKey);
    }, '删除排队消息失败');
  }, [conversationId, threadId, scopeKey, editingMessageId, runMutation]);

  return { handlePromote, handleMove, handleDelete };
}

function useQueueMutationRunner() {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runMutation: RunMutationFn = useCallback(async (messageId, task, fallbackMsg) => {
    setBusyId(messageId);
    setError(null);
    try { await task(); } catch (err) {
      setError(err instanceof Error && err.message.trim() ? err.message : fallbackMsg);
    } finally { setBusyId(null); }
  }, []);
  return { busyId, error, setError, clearError: () => setError(null), runMutation };
}

function useComposerQueueController(
  conversationId: string,
  threadId: string | null,
  scopeKey: string,
  items: readonly ConversationQueueItem[],
) {
  const queueEditTarget = useQueueEditTarget(scopeKey);
  const [collapsed, setCollapsed] = useState(false);
  const { busyId, error, setError, clearError, runMutation } = useQueueMutationRunner();

  useEffect(() => {
    reconcileQueueEditWithItems(scopeKey, items);
  }, [scopeKey, items, queueEditTarget]);

  const startEdit = useCallback((item: ConversationQueueItem) => {
    setError(null);
    startQueueItemEdit({ conversationId, threadId, messageId: item.messageId, recipientId: item.recipientId, text: item.text });
  }, [conversationId, threadId, setError]);

  const cancelEdit = useCallback(() => cancelQueueItemEdit(scopeKey), [scopeKey]);
  const itemActions = useQueueOrderAndDeleteActions({
    conversationId, threadId, scopeKey, items, editingMessageId: queueEditTarget?.messageId ?? null, runMutation,
  });

  return {
    editingId: queueEditTarget?.messageId ?? null,
    busyId,
    error,
    clearError,
    collapsed,
    toggleCollapsed: () => setCollapsed((prev) => !prev),
    startEdit,
    cancelEdit,
    ...itemActions,
  };
}

function QueueDockHeader({
  count, collapsed, error, onToggleCollapsed, onClearError,
}: {
  count: number;
  collapsed: boolean;
  error: string | null;
  onToggleCollapsed: () => void;
  onClearError: () => void;
}) {
  return (
    <>
      <div className="mbot-queue-header">
        <div className="mbot-queue-summary">
          <span className="mbot-queue-dot" aria-hidden="true" />
          <span className="mbot-queue-summary__text">待发送队列 · {count}</span>
        </div>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          className="mbot-queue-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? '展开待发送队列' : '收起待发送队列'}
          title={collapsed ? '展开待发送队列' : '收起待发送队列'}
          onClick={onToggleCollapsed}
        >
          {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </Button>
      </div>
      {error ? (
        <div className="mbot-queue-error" role="alert">
          <span>{error}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label="关闭队列错误" onClick={onClearError}><X size={12} /></Button>
        </div>
      ) : null}
    </>
  );
}

export function shouldShowComposerQueuePanel(
  conversation: ConversationRecord | null | undefined,
  itemCount: number,
): boolean {
  return itemCount > 0 && !isTrueMultiMemberGroupChat(conversation);
}

export function ComposerQueuePanel({ conversationId, threadId = null, compact = false }: ComposerQueuePanelProps) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const rawItems = useDaemonStore((s) => s.queuedItemsByScope[scopeKey] ?? EMPTY_QUEUE);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId));
  const partners = useDaemonStore((s) => s.partners);
  const items = useMemo(() => sortQueueItems(rawItems), [rawItems]);
  const ctrl = useComposerQueueController(conversationId, threadId, scopeKey, items);

  if (!shouldShowComposerQueuePanel(conversation, items.length)) return null;
  const dockClass = compact ? 'mbot-queue-dock mbot-queue-dock--compact' : 'mbot-queue-dock';

  return (
    <section className={dockClass} aria-label="待发送队列" data-testid="composer-queue-panel">
      <QueueDockHeader count={items.length} collapsed={ctrl.collapsed} error={ctrl.error} onToggleCollapsed={ctrl.toggleCollapsed} onClearError={ctrl.clearError} />
      {!ctrl.collapsed ? (
        <div className="mbot-queue-list" role="list" aria-label="排队消息列表">
          {items.map((item, index) => (
            <QueueItemRow
              key={`${item.recipientId}:${item.messageId}`}
              index={index}
              item={item}
              allItems={items}
              isGroupChat={conversation?.kind === 'group'}
              partners={partners}
              isEditing={ctrl.editingId === item.messageId}
              isBusy={ctrl.busyId === item.messageId}
              onStartEdit={ctrl.startEdit}
              onCancelEdit={ctrl.cancelEdit}
              onPromote={ctrl.handlePromote}
              onMove={ctrl.handleMove}
              onDelete={ctrl.handleDelete}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
