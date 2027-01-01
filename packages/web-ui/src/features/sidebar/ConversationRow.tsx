/**
 * Purpose: Cindy-aligned DM/Group conversation row with dual hover actions (⋮ + Archive), right-click menu, ⌘+Click new tab, label dot, and muted BellOff glyph.
 * Context: Uses sibling action container + portal ConversationRowMenu so nested interactive buttons never violate HTML5/React 19 semantics.
 * Exports/Usage: Export ConversationRow and ConversationRowProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./conversationRowActions.ts, ./ConversationRowMenu.tsx.
 */
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject, type TouchEvent as ReactTouchEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, ArchiveRestore, BellOff, Check, MessageSquare, MoreVertical, Pin, SlidersHorizontal } from 'lucide-react';
import '../../i18n/index.ts';
import { CountBadge, showToast } from '../../components/ui/index.ts';
import type { ChatMessageRecord, ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { EntityAvatar, GroupAvatar } from '../avatar/index.ts';
import {
  exportConversationFromSidebar, getConversationLabelColor, getConversationLabelColorHex,
  getConversationLabelColorMeta, getConversationMuted, type ConversationLabelColor,
} from './conversationRowActions.ts';
import { ConversationRowMenu, type MenuPositionTarget } from './ConversationRowMenu.tsx';
import { ConversationBottomLine, SubagentCountBadge } from './ConversationRowStatus.tsx';
import type { SplitPaneState, SplitSlot } from '../../store/splitPaneModel.ts';
import { useConversationRowSplitDrag } from './sidebarSplitDrag.ts';
import { handleSidebarConversationSelect, OpenInSplitButton, resolveRowSplitMeta, SplitSlotBadge, useSplitRowContext } from './sidebarSplitHelpers.ts';
import { getConversationRowTagBadges } from './sidebarAutomationModel.ts';
import type { ConversationMultiSelectBinding } from './sidebarMultiSelectModel.ts';
import { formatSidebarTime, getPartnerDisplayName, type ConversationAttention, type ConversationPreview } from './sidebarSelectors.ts';
import { resolveConversationMcpBadge } from './sidebarViewGrouping.ts';
import type { DiscoveredSidebarProject, SidebarTitleDisplay } from './sidebarViewOptions.ts';
import './sidebarAutomation.css';
import './sidebarSplit.css';

export interface ConversationRowProps {
  conversation: ConversationRecord; partners: readonly RegisteredPartnerRecord[]; rootMessages?: readonly ChatMessageRecord[];
  preview: ConversationPreview; runningSummary: string | null; attention: ConversationAttention;
  selected: boolean; pinned: boolean; knownProjects?: readonly DiscoveredSidebarProject[];
  onSelect: (conversationId: string) => void; onTogglePin: (conversationId: string) => void;
  onMarkRead: (conversationId: string) => void; onRename?: (conversation: ConversationRecord) => void;
  onToggleArchive?: (conversation: ConversationRecord) => void; onDelete?: (conversation: ConversationRecord) => void;
  onToggleMuted?: (conversation: ConversationRecord) => void;
  onSetLabelColor?: (conversation: ConversationRecord, color: ConversationLabelColor | null) => void;
  onMoveToProject?: (conversation: ConversationRecord, cwd: string) => void;
  onExport?: (conversation: ConversationRecord) => void; onOpenGroupSettings?: (conversation: ConversationRecord) => void;
  subagentCount?: number; hasRunningSubagents?: boolean; subagentsExpanded?: boolean; onToggleSubagents?: () => void;
  showTime?: boolean; showProgress?: boolean; titleDisplay?: SidebarTitleDisplay; minimalGroupRow?: boolean;
  multiSelect?: ConversationMultiSelectBinding; splitState?: SplitPaneState; splitViewportEligible?: boolean;
}

function ConversationLeadGlyph({
  conversation,
  partners,
  multiSelected = false,
}: {
  conversation: ConversationRecord;
  partners: readonly RegisteredPartnerRecord[];
  multiSelected?: boolean;
}) {
  if (multiSelected) {
    return (
      <span className="mbot-conv-lead-slot mbot-conv-lead-slot--multi-selected" aria-hidden="true" data-testid="conv-row-multi-check">
        <Check size={12} strokeWidth={2.5} />
      </span>
    );
  }
  const isGroup = conversation.kind === 'group' && conversation.members.length > 1;
  if (isGroup) {
    return (
      <span className="mbot-conv-lead-slot" aria-hidden="true">
        <GroupAvatar conversation={conversation} partners={partners} size="xs" />
      </span>
    );
  }
  const leadMember = conversation.members.find((m) => m.role === 'lead') ?? conversation.members[0];
  const dmPartnerId = conversation.dedicatedPartnerId?.trim() || leadMember?.partnerId;
  if (dmPartnerId) {
    const partner = partners.find((p) => p.partnerId === dmPartnerId);
    const displayName = getPartnerDisplayName(dmPartnerId, partners);
    return (
      <span className="mbot-conv-lead-slot" aria-hidden="true">
        <EntityAvatar id={dmPartnerId} name={displayName} avatar={partner?.avatar} avatarColor={partner?.avatarColor} size="xs" />
      </span>
    );
  }
  return (
    <span className="mbot-conv-lead-slot" aria-hidden="true">
      <MessageSquare size={13} strokeWidth={1.8} />
    </span>
  );
}

function ConversationMcpBadge({ conversation }: { conversation: ConversationRecord }) {
  const mcp = resolveConversationMcpBadge(conversation);
  if (!mcp) return null;
  return (
    <span
      title={mcp.title}
      aria-label={mcp.title}
      className="mbot-conv-mcp-badge"
      data-testid="conv-mcp-badge"
      style={{
        flexShrink: 0,
        padding: '0 4px',
        borderRadius: '4px',
        border: '1px solid var(--border-subtle)',
        backgroundColor: 'var(--bg-chip, var(--bg-elevated))',
        color: 'var(--text-tertiary)',
        fontFamily: 'var(--font-mono)',
        fontSize: '9.5px',
        fontWeight: 600,
        lineHeight: '14px',
        letterSpacing: '0.02em',
      }}
    >
      {mcp.label}
    </span>
  );
}

function ConversationStatusSlot(props: {
  attention: ConversationAttention;
  muted: boolean;
  subagentCount: number;
  hasRunningSubagents: boolean;
  subagentsExpanded?: boolean;
  onToggleSubagents?: () => void;
  showThinkingDot: boolean;
}) {
  const { t } = useTranslation('sidebar');
  const { attention, muted, showThinkingDot } = props;
  const permLabel = t('row.pendingPermissionsAria', { count: attention.pendingPermissionCount });
  return (
    <span className="mbot-conv-status-slot">
      <SubagentCountBadge
        subagentCount={props.subagentCount}
        hasRunningSubagents={props.hasRunningSubagents}
        subagentsExpanded={props.subagentsExpanded}
        onToggleSubagents={props.onToggleSubagents}
      />
      {attention.pendingPermissionCount > 0 ? (
        <span className="mbot-inline-status-dot mbot-inline-status-dot--awaiting" title={permLabel} aria-label={permLabel} />
      ) : null}
      {showThinkingDot ? (
        <span className="mbot-sidebar-pulse-dot mbot-thinking-pulse" title={t('row.partnerWorking')} aria-label={t('row.partnerWorking')} />
      ) : null}
      {muted ? (
        <BellOff size={11} className="mbot-conv-muted-icon" aria-label={t('row.mutedAria')} />
      ) : (
        <CountBadge count={attention.unreadCount} tone="unread" label={t('row.unreadMessagesAria', { count: attention.unreadCount })} />
      )}
    </span>
  );
}

function RowGroupSettingsButton({
  conversation,
  onOpenGroupSettings,
}: {
  conversation: ConversationRecord;
  onOpenGroupSettings: (conversation: ConversationRecord) => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <button
      type="button"
      className="mbot-conv-action-btn mbot-conv-action-btn--group-settings"
      data-testid={`group-chat-settings-btn-${conversation.id}`}
      aria-label={t('row.groupSettingsAria', { title: conversation.title })}
      title={t('row.groupSettingsTitle')}
      onClick={(e) => { e.stopPropagation(); onOpenGroupSettings(conversation); }}
    >
      <SlidersHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}

function RowHoverActionButtons({
  conversation, archived, menuOpen, minimalGroupRow, showSplitBtn, actionsRef, moreBtnRef, onToggleMenu, onToggleArchive, onOpenGroupSettings,
}: {
  conversation: ConversationRecord;
  archived: boolean;
  menuOpen: boolean;
  minimalGroupRow?: boolean;
  showSplitBtn: boolean;
  actionsRef: RefObject<HTMLDivElement | null>;
  moreBtnRef: RefObject<HTMLButtonElement | null>;
  onToggleMenu: () => void;
  onToggleArchive?: () => void;
  onOpenGroupSettings?: (conversation: ConversationRecord) => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div ref={actionsRef} className={`mbot-conv-actions${menuOpen ? ' mbot-conv-actions--open' : ''}`}>
      {showSplitBtn ? <OpenInSplitButton conversationId={conversation.id} viewportEligible /> : null}
      {onOpenGroupSettings ? <RowGroupSettingsButton conversation={conversation} onOpenGroupSettings={onOpenGroupSettings} /> : null}
      {!minimalGroupRow && onToggleArchive ? (
        <button
          type="button"
          className="mbot-conv-action-btn"
          data-testid="conv-row-quick-archive-btn"
          aria-label={t(archived ? 'row.unarchiveAria' : 'row.archiveAria')}
          title={t(archived ? 'row.unarchiveTitle' : 'row.archiveTitle')}
          onClick={(e) => { e.stopPropagation(); onToggleArchive(); }}
        >
          {archived ? <ArchiveRestore size={13} strokeWidth={1.8} aria-hidden="true" /> : <Archive size={13} strokeWidth={1.8} aria-hidden="true" />}
        </button>
      ) : null}
      {!minimalGroupRow ? (
        <button
          ref={moreBtnRef}
          type="button"
          className="mbot-conv-more-btn"
          data-testid="conv-row-more-btn"
          aria-label={t('row.moreActionsAria')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => { e.stopPropagation(); onToggleMenu(); }}
        >
          <MoreVertical size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function resolveShowDmProgress(props: ConversationRowProps, showProgress: boolean): boolean {
  if (!showProgress) return false;
  const isDm = props.conversation.kind === 'dm' || props.conversation.members.length <= 1;
  return isDm && props.attention.isThinking && props.attention.unreadCount === 0;
}

function buildRowButtonClassName(
  selected: boolean, multiSelected: boolean, hasSubagents: boolean, titleDisplay: SidebarTitleDisplay, splitFocused: boolean, splitSecondary: boolean,
): string {
  return [
    'mbot-conv-row',
    selected ? 'mbot-conv-row--selected' : '',
    multiSelected ? 'mbot-conv-row--multi-selected' : '',
    hasSubagents ? 'mbot-conv-row--has-branch' : '',
    titleDisplay === 'preview' ? 'mbot-conv-row--preview' : '',
    splitFocused ? 'mbot-conv-row--split-focused' : '',
    splitSecondary ? 'mbot-conv-row--split-secondary' : '',
  ].filter(Boolean).join(' ');
}

function ConversationTitleGroup({ conversation, pinned, splitSlot, splitFocused }: { conversation: ConversationRecord; pinned: boolean; splitSlot: SplitSlot | null; splitFocused: boolean }) {
  const { t } = useTranslation('sidebar');
  const labelColor = getConversationLabelColor(conversation);
  const labelHex = getConversationLabelColorHex(labelColor);
  const labelMeta = getConversationLabelColorMeta(labelColor);
  return (
    <span className="mbot-conv-title-group">
      {pinned ? <Pin size={11} strokeWidth={2} className="mbot-conv-pin-icon" aria-label={t('row.pinnedAria')} /> : null}
      {labelHex ? (
        <span className="mbot-conv-label-dot" style={{ backgroundColor: labelHex }} title={labelMeta ? t('row.labelTooltip', { label: labelMeta.label }) : undefined} aria-hidden="true" />
      ) : null}
      <span className="mbot-conv-title">{conversation.title}</span>
      {splitSlot ? <SplitSlotBadge slot={splitSlot} focused={splitFocused} /> : null}
      <ConversationMcpBadge conversation={conversation} />
      {getConversationRowTagBadges(conversation).map((b) => (
        <span key={b.kind} title={b.title} aria-label={b.title} className={`mbot-conv-origin-badge mbot-conv-origin-badge--${b.kind}`} data-testid={`conv-tag-badge-${b.kind}`}>{b.label}</span>
      ))}
    </span>
  );
}

const LONG_PRESS_DELAY_MS = 420;
const LONG_PRESS_MOVE_THRESHOLD_PX = 10;

interface TouchLongPressBindings {
  onTouchStart: (event: ReactTouchEvent<HTMLButtonElement>) => void;
  onTouchMove: (event: ReactTouchEvent<HTMLButtonElement>) => void;
  onTouchEnd: () => void;
  onTouchCancel: () => void;
  consumeLongPress: () => boolean;
}

function clearTimerHandle(ref: RefObject<ReturnType<typeof setTimeout> | null>): void {
  if (ref.current !== null) { clearTimeout(ref.current); ref.current = null; }
}

function useRowTouchLongPress(onLongPress: (x: number, y: number) => void): TouchLongPressBindings {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const triggeredRef = useRef(false);
  const clearPressTimer = useCallback(() => clearTimerHandle(timerRef), []);

  useEffect(() => () => { clearPressTimer(); clearTimerHandle(resetRef); }, [clearPressTimer]);

  const onTouchStart = useCallback((event: ReactTouchEvent<HTMLButtonElement>) => {
    clearPressTimer();
    triggeredRef.current = false;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    startRef.current = { x: touch.clientX, y: touch.clientY };
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      triggeredRef.current = true;
      if (typeof window !== 'undefined') window.getSelection?.()?.removeAllRanges();
      onLongPress(touch.clientX, touch.clientY);
      clearTimerHandle(resetRef);
      resetRef.current = setTimeout(() => { triggeredRef.current = false; resetRef.current = null; }, 600);
    }, LONG_PRESS_DELAY_MS);
  }, [clearPressTimer, onLongPress]);

  const onTouchMove = useCallback((event: ReactTouchEvent<HTMLButtonElement>) => {
    if (timerRef.current === null || !startRef.current || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (Math.abs(touch.clientX - startRef.current.x) > LONG_PRESS_MOVE_THRESHOLD_PX || Math.abs(touch.clientY - startRef.current.y) > LONG_PRESS_MOVE_THRESHOLD_PX) clearPressTimer();
  }, [clearPressTimer]);

  const consumeLongPress = useCallback(() => {
    if (!triggeredRef.current) return false;
    triggeredRef.current = false;
    return true;
  }, []);

  return { onTouchStart, onTouchMove, onTouchEnd: clearPressTimer, onTouchCancel: clearPressTimer, consumeLongPress };
}

interface ConversationRowButtonProps {
  rowProps: ConversationRowProps; subagentCount: number; hasSubagents: boolean; multiSelected: boolean;
  splitSlot: SplitSlot | null; splitFocused: boolean; splitSecondary: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void; onAuxClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  touchBindings?: Pick<TouchLongPressBindings, 'onTouchStart' | 'onTouchMove' | 'onTouchEnd' | 'onTouchCancel'>;
}

function ConversationRowButton({ rowProps, subagentCount, hasSubagents, multiSelected, splitSlot, splitFocused, splitSecondary, onClick, onAuxClick, touchBindings }: ConversationRowButtonProps) {
  const showTime = rowProps.showTime ?? true;
  const showProgress = rowProps.showProgress ?? true;
  const titleDisplay = rowProps.titleDisplay ?? 'title';
  const showDmProgress = resolveShowDmProgress(rowProps, showProgress);
  const rowCls = buildRowButtonClassName(rowProps.selected, multiSelected, hasSubagents, titleDisplay, splitFocused, splitSecondary);
  const showThinkingDot = showProgress && !showDmProgress && rowProps.attention.isThinking;
  const statusSlot = (
    <ConversationStatusSlot
      attention={rowProps.attention} muted={getConversationMuted(rowProps.conversation)}
      subagentCount={subagentCount} hasRunningSubagents={Boolean(rowProps.hasRunningSubagents)}
      subagentsExpanded={Boolean(rowProps.subagentsExpanded)} onToggleSubagents={rowProps.onToggleSubagents} showThinkingDot={showThinkingDot}
    />
  );

  return (
    <button
      type="button" className={rowCls} aria-current={rowProps.selected ? 'true' : undefined}
      data-conv-id={rowProps.conversation.id} data-multi-selected={multiSelected ? 'true' : undefined}
      data-split-slot={splitSlot ?? undefined}
      onClick={onClick} onAuxClick={onAuxClick} {...touchBindings}
    >
      <ConversationLeadGlyph conversation={rowProps.conversation} partners={rowProps.partners} multiSelected={multiSelected} />
      <span className="mbot-conv-body">
        <span className="mbot-conv-top">
          <ConversationTitleGroup conversation={rowProps.conversation} pinned={rowProps.pinned} splitSlot={splitSlot} splitFocused={splitFocused} />
          {showTime ? <span className="mbot-conv-time">{formatSidebarTime(rowProps.preview.timestamp)}</span> : null}
        </span>
        <ConversationBottomLine
          showDmProgress={showDmProgress} titleDisplay={titleDisplay}
          runningSummary={rowProps.runningSummary} previewText={rowProps.preview.text} statusSlot={statusSlot}
        />
      </span>
    </button>
  );
}

function buildConversationRowMenuProps(
  props: ConversationRowProps,
  menuTarget: MenuPositionTarget | null,
  actionsRef: RefObject<HTMLDivElement | null>,
  setMenuTarget: (next: MenuPositionTarget | null) => void,
) {
  const handleExport = (): void => {
    if (props.onExport) { props.onExport(props.conversation); return; }
    exportConversationFromSidebar({ conversation: props.conversation, messages: props.rootMessages ?? [], partners: props.partners, onNotify: showToast });
  };
  return {
    open: menuTarget !== null,
    target: menuTarget,
    triggerWrapRef: actionsRef,
    conversation: props.conversation,
    pinned: props.pinned,
    knownProjects: props.knownProjects ?? [],
    onClose: () => setMenuTarget(null),
    onTogglePin: () => props.onTogglePin(props.conversation.id),
    onRename: props.onRename ? () => props.onRename?.(props.conversation) : undefined,
    onToggleMuted: () => props.onToggleMuted?.(props.conversation),
    onSetLabelColor: (color: ConversationLabelColor | null) => props.onSetLabelColor?.(props.conversation, color),
    onMoveToProject: (cwd: string) => props.onMoveToProject?.(props.conversation, cwd),
    onExport: handleExport,
    onToggleArchive: props.onToggleArchive ? () => props.onToggleArchive?.(props.conversation) : undefined,
    onDelete: props.onDelete ? () => props.onDelete?.(props.conversation) : undefined,
    hasTemporaryVisible: props.multiSelect?.hasTemporaryVisible,
    onEnterMultiSelect: props.multiSelect ? () => props.multiSelect?.enterMultiSelect(props.conversation.id) : undefined,
    onSelectAllTemporary: props.multiSelect?.selectAllTemporary,
    splitState: props.splitState, splitViewportEligible: props.splitViewportEligible,
  };
}

function dispatchRowClick(event: ReactMouseEvent<HTMLButtonElement>, props: ConversationRowProps, hasSubagents: boolean, viewportEligible: boolean): void {
  if (event.metaKey || event.ctrlKey || event.button === 1) { handleSidebarConversationSelect(props.conversation.id, event, props.onSelect, { viewportEligible }); return; }
  if (props.multiSelect?.handleRowClick(event, props.conversation.id)) return;
  if (!event.altKey && props.selected && hasSubagents && props.onToggleSubagents) { props.onToggleSubagents(); return; }
  handleSidebarConversationSelect(props.conversation.id, event, props.onSelect, { viewportEligible });
}

function areRowDisplayMetricsEqual(prev: ConversationRowProps, next: ConversationRowProps): boolean {
  if (prev.preview.text !== next.preview.text || prev.preview.timestamp !== next.preview.timestamp) return false;
  return (
    prev.attention.isThinking === next.attention.isThinking &&
    prev.attention.pendingPermissionCount === next.attention.pendingPermissionCount &&
    prev.attention.unreadCount === next.attention.unreadCount
  );
}

function areConversationRowPropsEqual(prev: ConversationRowProps, next: ConversationRowProps): boolean {
  if (prev === next) return true;
  if (!areRowDisplayMetricsEqual(prev, next)) return false;
  const keys = Object.keys(next) as Array<keyof ConversationRowProps>;
  if (Object.keys(prev).length !== keys.length) return false;
  for (const k of keys) {
    if (k !== 'preview' && k !== 'attention' && !Object.is(prev[k], next[k])) return false;
  }
  return true;
}

function useRowInteractions(
  props: ConversationRowProps,
  viewportEligible: boolean,
  moreBtnRef: RefObject<HTMLButtonElement | null>,
  setMenuTarget: React.Dispatch<React.SetStateAction<MenuPositionTarget | null>>,
) {
  const propsRef = useRef(props);
  propsRef.current = props;
  const toggleMenu = useCallback(
    () => setMenuTarget((prev) => (prev !== null ? null : { anchorRect: moreBtnRef.current?.getBoundingClientRect() ?? null, pointer: null })),
    [moreBtnRef, setMenuTarget],
  );
  const archiveHandler = useCallback(() => propsRef.current.onToggleArchive?.(propsRef.current.conversation), []);
  const handleLongPress = useCallback((x: number, y: number) => {
    const cur = propsRef.current;
    if (cur.multiSelect?.handleRowContextMenu(cur.conversation.id, { x, y })) { setMenuTarget(null); return; }
    if (cur.minimalGroupRow) { cur.onOpenGroupSettings?.(cur.conversation); return; }
    setMenuTarget({ anchorRect: null, pointer: { x, y } });
  }, [setMenuTarget]);
  const { consumeLongPress, ...touchBindings } = useRowTouchLongPress(handleLongPress);
  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const cur = propsRef.current;
    event.preventDefault(); event.stopPropagation();
    if (typeof window !== 'undefined') window.getSelection?.()?.removeAllRanges();
    if (cur.multiSelect?.handleRowContextMenu(cur.conversation.id, { x: event.clientX, y: event.clientY })) { setMenuTarget(null); return; }
    if (!cur.minimalGroupRow) setMenuTarget({ anchorRect: null, pointer: { x: event.clientX, y: event.clientY } });
  }, [setMenuTarget]);
  const handleRowClick = useCallback((e: ReactMouseEvent<HTMLButtonElement>) => {
    if (consumeLongPress()) { e.preventDefault(); e.stopPropagation(); return; }
    const cur = propsRef.current;
    dispatchRowClick(e, cur, (cur.subagentCount ?? 0) > 0, viewportEligible);
  }, [consumeLongPress, viewportEligible]);
  const handleAuxClick = useCallback((e: ReactMouseEvent<HTMLButtonElement>) => {
    const cur = propsRef.current;
    if (e.button === 1) handleSidebarConversationSelect(cur.conversation.id, e, cur.onSelect, { viewportEligible });
  }, [viewportEligible]);
  return { toggleMenu, archiveHandler, touchBindings, handleContextMenu, handleRowClick, handleAuxClick };
}

export const ConversationRow = memo(function ConversationRow(props: ConversationRowProps) {
  const [menuTarget, setMenuTarget] = useState<MenuPositionTarget | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const { splitState, viewportEligible } = useSplitRowContext(props.splitState, props.splitViewportEligible);
  const { splitSlot, splitFocused, splitSecondary } = resolveRowSplitMeta(splitState, props.conversation.id, props.selected);
  const subagentCount = props.subagentCount ?? 0, hasSubagents = subagentCount > 0;
  const minimalGroupRow = Boolean(props.minimalGroupRow), multiSelected = Boolean(props.multiSelect?.selectedIds.has(props.conversation.id));
  const menuOpen = !minimalGroupRow && menuTarget !== null;
  const { isDragging, onPointerDown } = useConversationRowSplitDrag(props.conversation, viewportEligible, Boolean(props.multiSelect?.active));
  const wrapClass = `mbot-conv-row-wrap${props.selected ? ' mbot-conv-row-wrap--selected' : ''}${menuOpen ? ' mbot-conv-row-wrap--menu-open' : ''}${isDragging ? ' mbot-conv-row-wrap--dragging' : ''}`;
  const handlers = useRowInteractions(props, viewportEligible, moreBtnRef, setMenuTarget);
  return (
    <div className={wrapClass} onContextMenu={handlers.handleContextMenu} onPointerDown={onPointerDown}>
      <ConversationRowButton
        rowProps={props} subagentCount={subagentCount} hasSubagents={hasSubagents}
        multiSelected={multiSelected} splitSlot={splitSlot} splitFocused={splitFocused} splitSecondary={splitSecondary}
        touchBindings={handlers.touchBindings} onClick={handlers.handleRowClick} onAuxClick={handlers.handleAuxClick}
      />
      <RowHoverActionButtons
        conversation={props.conversation} archived={Boolean(props.conversation.archivedAt)} menuOpen={menuOpen}
        minimalGroupRow={minimalGroupRow} showSplitBtn={viewportEligible && splitSlot !== 'right'} actionsRef={actionsRef} moreBtnRef={moreBtnRef}
        onToggleMenu={handlers.toggleMenu} onToggleArchive={!minimalGroupRow && props.onToggleArchive ? handlers.archiveHandler : undefined} onOpenGroupSettings={props.onOpenGroupSettings}
      />
      {!minimalGroupRow ? <ConversationRowMenu {...buildConversationRowMenuProps(props, menuTarget, actionsRef, setMenuTarget)} /> : null}
    </div>
  );
}, areConversationRowPropsEqual);
