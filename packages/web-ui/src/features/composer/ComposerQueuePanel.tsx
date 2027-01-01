/**
 * Purpose: Interactive queued-messages control tray seamlessly docked above ComposerBar.
 * Context: Delegates editing to the main ComposerBar input via queueEditStore while providing Steer, reorder, and delete actions.
 * Exports/Usage: Export ComposerQueuePanel and ComposerQueuePanelProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./queueEditStore.ts.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, ChevronDown, ChevronUp, Pencil, X } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import {
  computeQueueMoveTargetIndex,
  formatQueuePreviewText,
  getQueueMoveBounds,
  resolveQueuePartnerLabel,
  sortQueueItems,
} from '../../store/daemonStateHistory.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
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
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-queue-item__actions">
      <Button variant="ghost" size="xs" disabled={p.busy} title={t('queuePanel.promoteTitle')} aria-label={t('queuePanel.promoteAria')} onClick={p.onPromote}>
        <ArrowUp size={12} aria-hidden="true" />
        <span>{t('queuePanel.promoteLabel')}</span>
      </Button>
      <QueueActionIconBtn title={t('queuePanel.moveUpTitle')} label={t('queuePanel.moveUpAria')} disabled={p.busy || !p.canMoveUp} onClick={p.onMoveUp} icon={<ChevronUp size={12} />} />
      <QueueActionIconBtn title={t('queuePanel.moveDownTitle')} label={t('queuePanel.moveDownAria')} disabled={p.busy || !p.canMoveDown} onClick={p.onMoveDown} icon={<ChevronDown size={12} />} />
      <QueueActionIconBtn title={t('queuePanel.editTitle')} label={t('queuePanel.editAria')} disabled={p.busy} onClick={p.onStartEdit} icon={<Pencil size={12} />} />
      <QueueActionIconBtn title={t('queuePanel.deleteTitle')} label={t('queuePanel.deleteAria')} disabled={p.busy} onClick={p.onDelete} icon={<X size={12} />} />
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

export function isQueueItemPreviewExpandable(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return normalized.includes('\n') || normalized.length > 80 || formatQueuePreviewText(text) !== normalized;
}

function QueueItemExpandToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation('composer');
  const label = expanded ? t('queuePanel.collapse') : t('queuePanel.expand');
  const ariaLabel = expanded ? t('queuePanel.collapseAria') : t('queuePanel.expandAria');
  return (
    <Button
      variant="ghost"
      size="xs"
      className="mbot-queue-item__expand-btn"
      data-testid="queue-item-expand-btn"
      aria-expanded={expanded}
      aria-label={ariaLabel}
      title={expanded ? t('queuePanel.collapse') : t('queuePanel.expandTitle')}
      onClick={onToggle}
    >
      {label}
    </Button>
  );
}

function resolveQueueItemBodyView(text: string, expanded: boolean) {
  const expandable = isQueueItemPreviewExpandable(text);
  const showFull = expanded && expandable;
  return {
    expandable,
    showFull,
    bodyClass: showFull ? 'mbot-queue-item__body mbot-queue-item__body--expanded' : 'mbot-queue-item__body',
    previewClass: showFull ? 'mbot-queue-item__preview mbot-queue-item__preview--expanded' : 'mbot-queue-item__preview',
    previewText: showFull ? (text.trim() || i18n.t('composer:queuePanel.emptyMessage')) : formatQueuePreviewText(text),
  };
}

function QueueItemBody(p: {
  index: number;
  item: ConversationQueueItem;
  isGroupChat: boolean;
  partnerLabel: string;
  view: ReturnType<typeof resolveQueueItemBodyView>;
}) {
  const { view } = p;
  return (
    <div className={view.bodyClass}>
      <span className="mbot-queue-item__index" aria-hidden="true">{p.index + 1}</span>
      {p.isGroupChat ? (
        <Badge tone="info" size="xs" mono className="mbot-queue-item__partner" data-testid="queue-item-partner-badge">
          @{p.partnerLabel}
        </Badge>
      ) : null}
      {p.item.deliveryMode === 'steer' ? <Badge tone="thinking" size="xs" mono>Steer</Badge> : null}
      <span className={view.previewClass} title={p.item.text} data-testid="queue-item-preview">{view.previewText}</span>
    </div>
  );
}

function QueueItemRow(p: QueueItemRowProps) {
  const { t } = useTranslation(['composer', 'common']);
  const [expanded, setExpanded] = useState(false);
  const bounds = getQueueMoveBounds(p.allItems, p.item.messageId, p.item.recipientId);
  const partnerLabel = resolveQueuePartnerLabel(p.item.recipientId, p.partners);
  const view = resolveQueueItemBodyView(p.item.text, expanded);
  const rowClass = `mbot-queue-item${p.isEditing ? ' mbot-queue-item--editing' : ''}${view.showFull ? ' mbot-queue-item--expanded' : ''}`;
  return (
    <div className={rowClass} role="listitem" data-message-id={p.item.messageId}>
      <div className="mbot-queue-item__main">
        <QueueItemBody
          index={p.index}
          item={p.item}
          isGroupChat={p.isGroupChat}
          partnerLabel={partnerLabel}
          view={view}
        />
        <div className="mbot-queue-item__controls">
          {view.expandable ? <QueueItemExpandToggle expanded={view.showFull} onToggle={() => setExpanded((prev) => !prev)} /> : null}
          {p.isEditing ? (
            <div className="mbot-queue-item__editing-controls">
              <span className="mbot-queue-item__editing-pill">{t('composer:queuePanel.editingPill')}</span>
              <Button variant="ghost" size="xs" disabled={p.isBusy} title={t('composer:queuePanel.cancelEditTitle')} onClick={p.onCancelEdit}>
                {t('common:cancel')}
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
    }, i18n.t('composer:queuePanel.promoteError'));
  }, [conversationId, threadId, runMutation]);

  const handleMove = useCallback((item: ConversationQueueItem, direction: 'up' | 'down') => {
    const newIndex = computeQueueMoveTargetIndex(items, item.messageId, item.recipientId, direction);
    if (newIndex === null) return;
    void runMutation(item.messageId, async () => {
      await daemonStore.moveQueuedMessage(conversationId, item.messageId, { recipientId: item.recipientId, newIndex, threadId });
    }, i18n.t('composer:queuePanel.moveError'));
  }, [conversationId, threadId, items, runMutation]);

  const handleDelete = useCallback((item: ConversationQueueItem) => {
    void runMutation(item.messageId, async () => {
      await daemonStore.cancelQueuedMessage(conversationId, item.messageId, { recipientId: item.recipientId, threadId });
      if (editingMessageId === item.messageId) cancelQueueItemEdit(scopeKey);
    }, i18n.t('composer:queuePanel.deleteError'));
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
  const { t } = useTranslation('composer');
  return (
    <>
      <button
        type="button"
        className="mbot-queue-header"
        data-testid="queue-header-toggle"
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('queuePanel.expandQueueAria') : t('queuePanel.collapseQueueAria')}
        title={collapsed ? t('queuePanel.expandQueueAria') : t('queuePanel.collapseQueueAria')}
        onClick={onToggleCollapsed}
      >
        <span className="mbot-queue-summary">
          <span className="mbot-queue-dot" aria-hidden="true" />
          <span className="mbot-queue-summary__text">{t('queuePanel.summary', { count })}</span>
        </span>
        <span className={collapsed ? 'mbot-queue-toggle mbot-queue-toggle--collapsed' : 'mbot-queue-toggle'} aria-hidden="true">
          <ChevronDown size={13} />
        </span>
      </button>
      {error ? (
        <div className="mbot-queue-error" role="alert">
          <span>{error}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label={t('queuePanel.dismissErrorAria')} onClick={onClearError}><X size={12} /></Button>
        </div>
      ) : null}
    </>
  );
}

export function shouldShowComposerQueuePanel(
  _conversation: ConversationRecord | null | undefined,
  itemCount: number,
): boolean {
  return itemCount > 0;
}

export function ComposerQueuePanel({ conversationId, threadId = null, compact = false }: ComposerQueuePanelProps) {
  const { t } = useTranslation('composer');
  const scopeKey = toScopeKey(conversationId, threadId);
  const rawItems = useDaemonStore((s) => s.queuedItemsByScope[scopeKey] ?? EMPTY_QUEUE);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId));
  const partners = useDaemonStore((s) => s.partners);
  const items = useMemo(() => sortQueueItems(rawItems), [rawItems]);
  const ctrl = useComposerQueueController(conversationId, threadId, scopeKey, items);

  if (!shouldShowComposerQueuePanel(conversation, items.length)) return null;
  const dockClass = compact ? 'mbot-queue-dock mbot-queue-dock--compact' : 'mbot-queue-dock';

  return (
    <section className={dockClass} aria-label={t('queuePanel.sectionAria')} data-testid="composer-queue-panel">
      <QueueDockHeader count={items.length} collapsed={ctrl.collapsed} error={ctrl.error} onToggleCollapsed={ctrl.toggleCollapsed} onClearError={ctrl.clearError} />
      <div
        className={ctrl.collapsed ? 'mbot-queue-body mbot-queue-body--collapsed' : 'mbot-queue-body'}
        aria-hidden={ctrl.collapsed || undefined}
        inert={ctrl.collapsed || undefined}
      >
        <div className="mbot-queue-body__inner">
          <div className="mbot-queue-list" role="list" aria-label={t('queuePanel.listAria')}>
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
        </div>
      </div>
    </section>
  );
}
