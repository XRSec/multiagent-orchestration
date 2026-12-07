/**
 * Purpose: Cindy-aligned DM/Group conversation row with dual hover actions (⋮ + Archive), right-click menu, ⌘+Click new tab, label dot, and muted BellOff glyph.
 * Context: Uses sibling action container + portal ConversationRowMenu so nested interactive buttons never violate HTML5/React 19 semantics.
 * Exports/Usage: Export ConversationRow and ConversationRowProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./conversationRowActions.ts, ./ConversationRowMenu.tsx.
 */
import { useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import {
  Archive, ArchiveRestore, BellOff, Bot, ChevronDown, ChevronRight,
  MessageSquare, MoreVertical, Pin, Sparkles, Users,
} from 'lucide-react';
import { CountBadge, showToast } from '../../components/ui/index.ts';
import type { ChatMessageRecord, ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import {
  exportConversationFromSidebar,
  getConversationLabelColor,
  getConversationLabelColorHex,
  getConversationLabelColorMeta,
  getConversationMuted,
  openConversationInNewTab,
  type ConversationLabelColor,
} from './conversationRowActions.ts';
import { ConversationRowMenu, type MenuPositionTarget } from './ConversationRowMenu.tsx';
import { formatSidebarTime, type ConversationAttention, type ConversationPreview } from './sidebarSelectors.ts';
import { resolveConversationMcpBadge } from './sidebarViewGrouping.ts';
import type { DiscoveredSidebarProject, SidebarTitleDisplay } from './sidebarViewOptions.ts';

export interface ConversationRowProps {
  conversation: ConversationRecord;
  partners: readonly RegisteredPartnerRecord[];
  rootMessages?: readonly ChatMessageRecord[];
  preview: ConversationPreview;
  runningSummary: string | null;
  attention: ConversationAttention;
  selected: boolean;
  pinned: boolean;
  knownProjects?: readonly DiscoveredSidebarProject[];
  onSelect: (conversationId: string) => void;
  onTogglePin: (conversationId: string) => void;
  onMarkRead: (conversationId: string) => void;
  onRename?: (conversation: ConversationRecord) => void;
  onToggleArchive?: (conversation: ConversationRecord) => void;
  onDelete?: (conversation: ConversationRecord) => void;
  onToggleMuted?: (conversation: ConversationRecord) => void;
  onSetLabelColor?: (conversation: ConversationRecord, color: ConversationLabelColor | null) => void;
  onMoveToProject?: (conversation: ConversationRecord, cwd: string) => void;
  onExport?: (conversation: ConversationRecord) => void;
  subagentCount?: number;
  hasRunningSubagents?: boolean;
  subagentsExpanded?: boolean;
  onToggleSubagents?: () => void;
  showTime?: boolean;
  showProgress?: boolean;
  titleDisplay?: SidebarTitleDisplay;
}

function ConversationLeadGlyph({ conversation }: { conversation: ConversationRecord }) {
  const isGroup = conversation.kind === 'group' && conversation.members.length > 1;
  return (
    <span className="mbot-conv-lead-slot" aria-hidden="true">
      {isGroup ? <Users size={13} strokeWidth={1.8} /> : <MessageSquare size={13} strokeWidth={1.8} />}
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

function ConversationBottomLine(props: {
  showDmProgress: boolean;
  showProgress: boolean;
  titleDisplay: SidebarTitleDisplay;
  runningSummary: string | null;
  previewText: string;
  attention: ConversationAttention;
  muted: boolean;
  subagentCount: number;
  hasRunningSubagents: boolean;
}) {
  const { attention, muted, subagentCount, hasRunningSubagents } = props;
  const subCls = `mbot-conv-subtitle${props.titleDisplay === 'preview' ? ' mbot-conv-subtitle--emphasized' : ''}`;
  return (
    <span className="mbot-conv-bottom">
      {props.showDmProgress ? (
        <span className="mbot-conv-progress mbot-thinking-pulse">
          <Sparkles size={11} aria-hidden="true" />
          <span className="mbot-conv-progress__text">{props.runningSummary ?? '正在思考…'}</span>
        </span>
      ) : (
        <span className={subCls}>{props.previewText}</span>
      )}
      <span className="mbot-conv-status-slot">
        {subagentCount > 0 ? (
          <span
            className={`mbot-conv-sub-badge${hasRunningSubagents ? ' mbot-conv-sub-badge--running' : ''}`}
            title={`${subagentCount} 个子代理${hasRunningSubagents ? '（运行中）' : ''}`}
          >
            <Bot size={10} aria-hidden="true" />
            <span>{subagentCount}</span>
          </span>
        ) : null}
        {attention.pendingPermissionCount > 0 ? (
          <span className="mbot-inline-status-dot mbot-inline-status-dot--awaiting" title={`${attention.pendingPermissionCount} 条待处理权限审批`} aria-label={`${attention.pendingPermissionCount} 条待处理权限审批`} />
        ) : null}
        {props.showProgress && !props.showDmProgress && attention.isThinking ? (
          <span className="mbot-sidebar-pulse-dot mbot-thinking-pulse" title="伙伴正在工作" aria-label="伙伴正在工作" />
        ) : null}
        {muted ? (
          <BellOff size={11} className="mbot-conv-muted-icon" aria-label="已开启消息免打扰" />
        ) : (
          <CountBadge count={attention.unreadCount} tone="unread" label={`${attention.unreadCount} 条未读消息`} />
        )}
      </span>
    </span>
  );
}

function ConversationExpandChevron({
  conversationId, subagentCount, expanded, onToggle,
}: {
  conversationId: string; subagentCount: number; expanded: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`mbot-conv-expand-btn${expanded ? ' mbot-conv-expand-btn--open' : ''}`}
      aria-expanded={expanded}
      aria-label={expanded ? `收起 ${subagentCount} 个子代理` : `展开 ${subagentCount} 个子代理`}
      title={expanded ? '收起子代理' : `展开 ${subagentCount} 个子代理`}
      data-testid={`conv-subagent-toggle-${conversationId}`}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
    >
      {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
    </button>
  );
}

function RowHoverActionButtons({
  archived, menuOpen, actionsRef, moreBtnRef, onToggleMenu, onToggleArchive,
}: {
  archived: boolean;
  menuOpen: boolean;
  actionsRef: RefObject<HTMLDivElement | null>;
  moreBtnRef: RefObject<HTMLButtonElement | null>;
  onToggleMenu: () => void;
  onToggleArchive?: () => void;
}) {
  return (
    <div ref={actionsRef} className={`mbot-conv-actions${menuOpen ? ' mbot-conv-actions--open' : ''}`}>
      {onToggleArchive ? (
        <button
          type="button"
          className="mbot-conv-action-btn"
          data-testid="conv-row-quick-archive-btn"
          aria-label={archived ? '取消归档' : '归档对话'}
          title={archived ? '取消归档 (⌘E)' : '归档 (⌘E)'}
          onClick={(e) => { e.stopPropagation(); onToggleArchive(); }}
        >
          {archived ? <ArchiveRestore size={13} strokeWidth={1.8} aria-hidden="true" /> : <Archive size={13} strokeWidth={1.8} aria-hidden="true" />}
        </button>
      ) : null}
      <button
        ref={moreBtnRef}
        type="button"
        className="mbot-conv-more-btn"
        data-testid="conv-row-more-btn"
        aria-label="对话快捷操作"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => { e.stopPropagation(); onToggleMenu(); }}
      >
        <MoreVertical size={14} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

function resolveShowDmProgress(props: ConversationRowProps, showProgress: boolean): boolean {
  if (!showProgress) return false;
  const isDm = props.conversation.kind === 'dm' || props.conversation.members.length <= 1;
  return isDm && props.attention.isThinking && props.attention.unreadCount === 0;
}

function ConversationRowButton(props: {
  rowProps: ConversationRowProps;
  subagentCount: number;
  hasSubagents: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  const { rowProps, subagentCount, hasSubagents, onClick } = props;
  const showTime = rowProps.showTime ?? true;
  const showProgress = rowProps.showProgress ?? true;
  const titleDisplay = rowProps.titleDisplay ?? 'title';
  const showDmProgress = resolveShowDmProgress(rowProps, showProgress);
  const labelColor = getConversationLabelColor(rowProps.conversation);
  const labelHex = getConversationLabelColorHex(labelColor);
  const labelMeta = getConversationLabelColorMeta(labelColor);
  const rowCls = `mbot-conv-row${rowProps.selected ? ' mbot-conv-row--selected' : ''}${hasSubagents ? ' mbot-conv-row--has-branch' : ''}${titleDisplay === 'preview' ? ' mbot-conv-row--preview' : ''}`;

  return (
    <button type="button" className={rowCls} aria-current={rowProps.selected ? 'true' : undefined} onClick={onClick}>
      {hasSubagents ? <span className="mbot-conv-lead-spacer" aria-hidden="true" /> : <ConversationLeadGlyph conversation={rowProps.conversation} />}
      <span className="mbot-conv-body">
        <span className="mbot-conv-top">
          <span className="mbot-conv-title-group">
            {rowProps.pinned ? <Pin size={11} strokeWidth={2} className="mbot-conv-pin-icon" aria-label="已置顶" /> : null}
            {labelHex ? (
              <span className="mbot-conv-label-dot" style={{ backgroundColor: labelHex }} title={labelMeta ? `标签：${labelMeta.label}` : undefined} aria-hidden="true" />
            ) : null}
            <span className="mbot-conv-title">{rowProps.conversation.title}</span>
            <ConversationMcpBadge conversation={rowProps.conversation} />
          </span>
          {showTime ? <span className="mbot-conv-time">{formatSidebarTime(rowProps.preview.timestamp)}</span> : null}
        </span>
        <ConversationBottomLine
          showDmProgress={showDmProgress} showProgress={showProgress} titleDisplay={titleDisplay}
          runningSummary={rowProps.runningSummary} previewText={rowProps.preview.text}
          attention={rowProps.attention} muted={getConversationMuted(rowProps.conversation)}
          subagentCount={subagentCount} hasRunningSubagents={Boolean(rowProps.hasRunningSubagents)}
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
  };
}

export function ConversationRow(props: ConversationRowProps) {
  const [menuTarget, setMenuTarget] = useState<MenuPositionTarget | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const subagentCount = props.subagentCount ?? 0;
  const hasSubagents = subagentCount > 0;
  const menuOpen = menuTarget !== null;

  const handleRowClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (event.metaKey || event.ctrlKey) { event.preventDefault(); openConversationInNewTab(props.conversation.id); return; }
    if (props.selected && hasSubagents && props.onToggleSubagents) { props.onToggleSubagents(); return; }
    props.onSelect(props.conversation.id);
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    setMenuTarget({ anchorRect: null, pointer: { x: event.clientX, y: event.clientY } });
  };

  return (
    <div
      className={`mbot-conv-row-wrap${props.selected ? ' mbot-conv-row-wrap--selected' : ''}${menuOpen ? ' mbot-conv-row-wrap--menu-open' : ''}`}
      onContextMenu={handleContextMenu}
    >
      {hasSubagents && props.onToggleSubagents ? (
        <ConversationExpandChevron conversationId={props.conversation.id} subagentCount={subagentCount} expanded={Boolean(props.subagentsExpanded)} onToggle={props.onToggleSubagents} />
      ) : null}
      <ConversationRowButton rowProps={props} subagentCount={subagentCount} hasSubagents={hasSubagents} onClick={handleRowClick} />
      <RowHoverActionButtons
        archived={Boolean(props.conversation.archivedAt)} menuOpen={menuOpen} actionsRef={actionsRef} moreBtnRef={moreBtnRef}
        onToggleMenu={() => setMenuTarget(menuOpen ? null : { anchorRect: moreBtnRef.current?.getBoundingClientRect() ?? null, pointer: null })}
        onToggleArchive={props.onToggleArchive ? () => props.onToggleArchive?.(props.conversation) : undefined}
      />
      <ConversationRowMenu {...buildConversationRowMenuProps(props, menuTarget, actionsRef, setMenuTarget)} />
    </div>
  );
}
