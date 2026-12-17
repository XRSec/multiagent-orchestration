/**
 * Purpose: Floating Attention Inbox popover with filter pills, inline permission Allow/Deny quick actions, and click-to-jump navigation.
 * Context: Renders prioritized pending permissions, waiting decisions, turn errors, and unread replies in a solid-surface popover.
 * Exports/Usage: Export AttentionInboxPopover and AttentionInboxPopoverProps.
 * Prerequisites: React 19, react-dom, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./attentionInboxModel.ts.
 */
import { useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowUpRight, HelpCircle, MessageSquareDot, ShieldAlert } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { PermissionRespondInput } from '../../types/index.ts';
import { buildPermissionActionPlan, type PermissionButtonSpec } from '../threads-cards/threadsCardsModel.ts';
import { navigateToAttentionItem } from './attentionInboxActions.ts';
import {
  ATTENTION_FILTER_TABS,
  filterAttentionItems,
  type AttentionFilterMode,
  type AttentionItem,
  type AttentionItemKind,
} from './attentionInboxModel.ts';
import './attentionInbox.css';

export interface AttentionAnchorRect {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export interface AttentionInboxPopoverProps {
  readonly items: readonly AttentionItem[];
  readonly open?: boolean;
  readonly anchorRect?: AttentionAnchorRect | null;
  readonly popoverRef?: RefObject<HTMLDivElement | null>;
  readonly inline?: boolean;
  readonly initialFilter?: AttentionFilterMode;
  readonly onClose: () => void;
  readonly onSelectItem?: (item: AttentionItem) => Promise<void> | void;
  readonly onRespondPermission?: (requestId: string, input: PermissionRespondInput) => Promise<void>;
  readonly onJumpNext?: () => Promise<unknown> | void;
}

const KIND_META = {
  pending_permission: { labelKey: 'attention.kinds.pendingPermission', tone: 'warn' },
  waiting_decision: { labelKey: 'attention.kinds.waitingDecision', tone: 'warn' },
  turn_error: { labelKey: 'attention.kinds.turnError', tone: 'danger' },
  unread_reply: { labelKey: 'attention.kinds.unreadReply', tone: 'info' },
} as const satisfies Record<AttentionItemKind, { labelKey: string; tone: 'warn' | 'info' | 'danger' | 'neutral' }>;

function KindIcon({ kind }: { readonly kind: AttentionItemKind }) {
  if (kind === 'pending_permission') return <ShieldAlert size={13} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />;
  if (kind === 'waiting_decision') return <HelpCircle size={13} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />;
  if (kind === 'turn_error') return <AlertCircle size={13} aria-hidden="true" style={{ color: 'var(--status-danger)', flexShrink: 0 }} />;
  return <MessageSquareDot size={13} aria-hidden="true" style={{ color: 'var(--status-info)', flexShrink: 0 }} />;
}

function clampPopoverPosition(anchor?: AttentionAnchorRect | null): { top: number; left: number } {
  if (!anchor || typeof window === 'undefined') return { top: 56, left: 16 };
  const width = 368;
  const maxLeft = Math.max(8, window.innerWidth - width - 8);
  const maxTop = Math.max(8, window.innerHeight - 360);
  return {
    top: Math.min(maxTop, Math.max(8, anchor.bottom + 6)),
    left: Math.min(maxLeft, Math.max(8, anchor.left)),
  };
}

function AttentionPermissionActions({
  item,
  busyKey,
  onAction,
}: {
  readonly item: AttentionItem;
  readonly busyKey: string | null;
  readonly onAction: (item: AttentionItem, spec: PermissionButtonSpec, ev: ReactMouseEvent) => void;
}) {
  const ticket = item.ticket;
  if (!ticket) return null;
  const specs = buildPermissionActionPlan(ticket.options);
  return (
    <div className="mbot-attention-card__actions">
      {specs.map((spec) => (
        <Button
          key={spec.key}
          size="xs"
          variant={spec.variant}
          loading={busyKey === `${ticket.requestId}:${spec.key}`}
          disabled={busyKey !== null}
          data-permission-action={spec.cancelled || spec.variant === 'danger' ? 'deny' : 'allow'}
          onClick={(ev) => onAction(item, spec, ev)}
        >
          <span>{spec.label}</span>
        </Button>
      ))}
    </div>
  );
}

function AttentionItemCard({
  item,
  busyKey,
  errorMsg,
  onJump,
  onAction,
}: {
  readonly item: AttentionItem;
  readonly busyKey: string | null;
  readonly errorMsg: string | null;
  readonly onJump: (item: AttentionItem) => void;
  readonly onAction: (item: AttentionItem, spec: PermissionButtonSpec, ev: ReactMouseEvent) => void;
}) {
  const { t } = useTranslation('partners');
  const meta = KIND_META[item.kind];
  const handleKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onJump(item);
    }
  };
  return (
    <div
      role="button"
      tabIndex={0}
      className={`mbot-attention-card mbot-attention-card--${item.kind}`}
      data-testid={`attention-item-${item.id}`}
      data-attention-kind={item.kind}
      onClick={() => onJump(item)}
      onKeyDown={handleKeyDown}
    >
      <div className="mbot-attention-card__head">
        <span className="mbot-attention-card__kind">
          <KindIcon kind={item.kind} />
          <span className="mbot-attention-card__title">{item.title}</span>
        </span>
        <Badge tone={meta.tone} size="xs">{t(meta.labelKey)}</Badge>
      </div>
      <div className="mbot-attention-card__conv">
        {item.conversationTitle}{item.threadId ? ` · ${t('attention.threadSuffix')}` : ''}
      </div>
      {item.subtitle ? <div className="mbot-attention-card__subtitle">{item.subtitle}</div> : null}
      {item.kind === 'pending_permission' ? (
        <AttentionPermissionActions item={item} busyKey={busyKey} onAction={onAction} />
      ) : null}
      {errorMsg ? <div className="mbot-attention-card__error" role="alert">{errorMsg}</div> : null}
    </div>
  );
}

function AttentionFilterPills({
  items,
  filter,
  onSelect,
}: {
  readonly items: readonly AttentionItem[];
  readonly filter: AttentionFilterMode;
  readonly onSelect: (mode: AttentionFilterMode) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-attention-popover__filters" role="tablist" aria-label={t('attention.filterAria')}>
      {ATTENTION_FILTER_TABS.map((tab) => {
        const count = filterAttentionItems(items, tab.id).length;
        const active = filter === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`attention-filter-${tab.id}`}
            className={`mbot-attention-filter-pill${active ? ' mbot-attention-filter-pill--active' : ''}`}
            onClick={() => onSelect(tab.id)}
          >
            <span>{tab.label}</span>
            <span>({count})</span>
          </button>
        );
      })}
    </div>
  );
}

function AttentionPopoverHeader({
  items,
  onClose,
  onJumpNext,
}: {
  readonly items: readonly AttentionItem[];
  readonly onClose: () => void;
  readonly onJumpNext?: () => Promise<unknown> | void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-attention-popover__header">
      <span className="mbot-attention-popover__title">
        <span>{t('attention.inboxTitle')}</span>
        <Badge tone={items.some((i) => i.blocking) ? 'warn' : 'info'} size="xs">{items.length}</Badge>
      </span>
      {items.length > 0 && onJumpNext ? (
        <button
          type="button"
          className="mbot-attention-popover__jump"
          data-testid="attention-inbox-jump-next"
          onClick={() => {
            onClose();
            void onJumpNext();
          }}
        >
          <span>{t('attention.nextItem')}</span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function AttentionPopoverList({
  visibleItems,
  busyKey,
  errorsById,
  onJump,
  onAction,
}: {
  readonly visibleItems: readonly AttentionItem[];
  readonly busyKey: string | null;
  readonly errorsById: Readonly<Record<string, string>>;
  readonly onJump: (item: AttentionItem) => void;
  readonly onAction: (item: AttentionItem, spec: PermissionButtonSpec, ev: ReactMouseEvent) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-attention-popover__list">
      {visibleItems.length === 0 ? (
        <div className="mbot-attention-empty">{t('attention.emptyFiltered')}</div>
      ) : (
        visibleItems.map((item) => (
          <AttentionItemCard
            key={item.id}
            item={item}
            busyKey={busyKey}
            errorMsg={errorsById[item.id] ?? null}
            onJump={onJump}
            onAction={onAction}
          />
        ))
      )}
    </div>
  );
}

function useAttentionPopoverActions(props: AttentionInboxPopoverProps) {
  const { t } = useTranslation('partners');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});

  const handleJump = (item: AttentionItem): void => {
    props.onClose();
    if (props.onSelectItem) {
      void props.onSelectItem(item);
      return;
    }
    void navigateToAttentionItem(item);
  };

  const handlePermissionAction = (
    item: AttentionItem,
    spec: PermissionButtonSpec,
    ev: ReactMouseEvent,
  ): void => {
    ev.stopPropagation();
    const ticket = item.ticket;
    if (!ticket) return;
    const respond = props.onRespondPermission ?? ((id, input) => daemonStore.respondPermission(id, input));
    const payload: PermissionRespondInput = spec.cancelled ? { cancelled: true } : { optionId: spec.optionId };
    setBusyKey(`${ticket.requestId}:${spec.key}`);
    void respond(ticket.requestId, payload)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : t('attention.permissionRespondFailed');
        setErrorsById((prev) => ({ ...prev, [item.id]: message }));
      })
      .finally(() => setBusyKey(null));
  };

  return { busyKey, errorsById, handleJump, handlePermissionAction };
}

export function AttentionInboxPopover(props: AttentionInboxPopoverProps) {
  const { t } = useTranslation('partners');
  const { items, open = true, anchorRect, popoverRef, inline = false, initialFilter = 'all' } = props;
  const [filter, setFilter] = useState<AttentionFilterMode>(initialFilter);
  const { busyKey, errorsById, handleJump, handlePermissionAction } = useAttentionPopoverActions(props);

  if (!open) return null;

  const visibleItems = filterAttentionItems(items, filter);
  const pos = clampPopoverPosition(anchorRect);
  const content = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('attention.inboxTitle')}
      data-testid="attention-inbox-popover"
      className="mbot-attention-popover"
      style={inline ? undefined : { top: `${pos.top}px`, left: `${pos.left}px` }}
      onClick={(ev) => ev.stopPropagation()}
      onMouseDown={(ev) => ev.stopPropagation()}
    >
      <AttentionPopoverHeader items={items} onClose={props.onClose} onJumpNext={props.onJumpNext} />
      <AttentionFilterPills items={items} filter={filter} onSelect={setFilter} />
      <AttentionPopoverList
        visibleItems={visibleItems}
        busyKey={busyKey}
        errorsById={errorsById}
        onJump={handleJump}
        onAction={handlePermissionAction}
      />
    </div>
  );

  if (inline || typeof document === 'undefined') return content;
  return createPortal(content, document.body);
}
