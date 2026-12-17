/**
 * Purpose: 52px collapsed pure icon rail (SidebarIconRail) honoring sidebarShortcuts and bottom Settings trigger.
 * Context: Rendered by SidebarPane when sidebarCollapsed === true; keeps New Chat + Search at top and Settings/Theme/Expand at bottom.
 * Exports/Usage: Export SidebarIconRail and SidebarIconRailProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./SidebarIconButton.tsx, ./SidebarFooterBar.tsx.
 */
import { useTranslation } from 'react-i18next';
import { Blocks, CirclePlus, Clock, Download, Moon, PanelLeftOpen, Search, Settings, Sun } from 'lucide-react';
import '../../i18n/index.ts';
import { CountBadge, Tooltip } from '../../components/ui/index.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConnectionStatus,
  ConversationRecord,
  DaemonHealthSnapshot,
  PermissionTicketRecord,
  RegisteredPartnerRecord,
  ScopeKey,
  SidebarShortcutsConfig,
  ThemeMode,
  WorkbenchNavTab,
} from '../../types/index.ts';
import { resolveSidebarSettingsAlert, resolveVisibleSidebarShortcuts } from './SidebarFooterBar.tsx';
import { SidebarIconButton, type RailDotTone } from './SidebarIconButton.tsx';
import {
  getConversationAttention,
  getPartnerDisplayName,
  getPartnerInitial,
  getPartnerRosterStatus,
  isDedicatedPartnerChat,
} from './sidebarSelectors.ts';

export interface SidebarIconRailProps {
  connectionStatus: ConnectionStatus;
  health: DaemonHealthSnapshot | null;
  brokerDegraded: boolean;
  statusTooltip: string;
  theme: ThemeMode;
  activeNav: WorkbenchNavTab;
  activeConversationId: string | null;
  shortcuts?: SidebarShortcutsConfig;
  unimportedCount: number;
  partners: readonly RegisteredPartnerRecord[];
  sortedConversations: readonly ConversationRecord[];
  pinnedConversationIds: readonly string[];
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  effectiveReadSeqByConv: Record<string, number>;
  onOpenHealth: () => void;
  onNewCollaboration: () => void;
  onExpandAndSearch: () => void;
  onOpenImportModal: () => void;
  onSelectNav: (tab: WorkbenchNavTab) => void;
  onToggleSettings: () => void;
  onPartnerActivate: (partner: RegisteredPartnerRecord) => void;
  onSelectConversation: (conversationId: string) => void;
  onToggleTheme: () => void;
  onExpandSidebar: () => void;
}

interface RailAvatarItemProps {
  label: string;
  initial: string;
  active: boolean;
  dotTone: RailDotTone | null;
  onClick: () => void;
}

function resolvePartnerRailDot(st: {
  isThinkingInDm: boolean;
  unreadDmCount: number;
  pendingPermissionCount: number;
}): RailDotTone | null {
  if (st.pendingPermissionCount > 0) return 'awaiting';
  if (st.isThinkingInDm) return 'thinking';
  if (st.unreadDmCount > 0) return 'ok';
  return null;
}

function RailAvatarItem(props: RailAvatarItemProps) {
  const dotClass = props.dotTone
    ? `mbot-rail-avatar__dot mbot-rail-avatar__dot--${props.dotTone}${props.dotTone === 'thinking' ? ' mbot-thinking-pulse' : ''}`
    : '';
  return (
    <Tooltip content={props.label} side="right">
      <button
        type="button"
        aria-label={props.label}
        aria-current={props.active ? 'true' : undefined}
        className={`mbot-rail-avatar${props.active ? ' mbot-rail-avatar--active' : ''}`}
        onClick={props.onClick}
      >
        <span className="mbot-rail-avatar__circle">{props.initial}</span>
        {props.dotTone ? <span className={dotClass} aria-hidden="true" /> : null}
      </button>
    </Tooltip>
  );
}

function RailTopActions(props: SidebarIconRailProps) {
  const { t } = useTranslation('sidebar');
  const visible = new Set(resolveVisibleSidebarShortcuts(props.shortcuts));
  return (
    <div className="mbot-sidebar-rail__actions">
      <SidebarIconButton
        icon={CirclePlus}
        label={t('rail.newChat')}
        active={props.activeNav === 'chat' && props.activeConversationId === null}
        onClick={props.onNewCollaboration}
      />
      <SidebarIconButton icon={Search} label={t('rail.searchChats')} onClick={props.onExpandAndSearch} />
      {visible.has('partners') ? (
        <SidebarIconButton icon={Blocks} label={t('rail.partnersManage')} active={props.activeNav === 'partners'} onClick={() => props.onSelectNav('partners')} />
      ) : null}
      {visible.has('import-sessions') ? (
        <SidebarIconButton
          icon={Download}
          label={props.unimportedCount > 0 ? t('rail.importSessionsCount', { count: props.unimportedCount }) : t('rail.importSessions')}
          badge={props.unimportedCount > 0 ? <CountBadge count={props.unimportedCount} label={t('rail.unimportedBadgeAria', { count: props.unimportedCount })} /> : undefined}
          onClick={props.onOpenImportModal}
        />
      ) : null}
      {visible.has('routines') ? (
        <SidebarIconButton icon={Clock} label={t('rail.routines')} active={props.activeNav === 'routines'} onClick={() => props.onSelectNav('routines')} />
      ) : null}
    </div>
  );
}

function selectNotableRailGroups(props: SidebarIconRailProps): ConversationRecord[] {
  const pinnedSet = new Set(props.pinnedConversationIds);
  return props.sortedConversations.filter((conv) => {
    if (conv.kind !== 'group') return false;
    if (isDedicatedPartnerChat(conv)) return false;
    if (conv.id === props.activeConversationId || pinnedSet.has(conv.id)) return true;
    const attn = getConversationAttention({
      conversationId: conv.id,
      activeConversationId: props.activeConversationId,
      activeTurnsByScope: props.activeTurnsByScope,
      permissionsByConv: props.permissionsByConv,
      messagesByScope: props.messagesByScope,
      lastReadSeqByConv: props.effectiveReadSeqByConv,
    });
    return attn.isThinking || attn.unreadCount > 0 || attn.pendingPermissionCount > 0;
  });
}

function renderGroupRailItem(g: ConversationRecord, props: SidebarIconRailProps, groupLabel: string) {
  const attn = getConversationAttention({
    conversationId: g.id,
    activeConversationId: props.activeConversationId,
    activeTurnsByScope: props.activeTurnsByScope,
    permissionsByConv: props.permissionsByConv,
    messagesByScope: props.messagesByScope,
    lastReadSeqByConv: props.effectiveReadSeqByConv,
  });
  const dot: RailDotTone | null =
    attn.pendingPermissionCount > 0 ? 'awaiting' : attn.unreadCount > 0 ? 'unread' : attn.isThinking ? 'thinking' : null;
  const fallback = g.members[0] ? getPartnerDisplayName(g.members[0].partnerId, props.partners) : g.title;
  return (
    <RailAvatarItem
      key={g.id}
      label={groupLabel}
      initial={getPartnerInitial(g.title || fallback)}
      active={props.activeNav === 'chat' && g.id === props.activeConversationId}
      dotTone={dot}
      onClick={() => props.onSelectConversation(g.id)}
    />
  );
}

function RailRosterAvatars(props: SidebarIconRailProps) {
  const { t } = useTranslation('sidebar');
  const notableGroups = selectNotableRailGroups(props);
  return (
    <div className="mbot-sidebar-rail__roster">
      {props.partners.map((p) => {
        const st = getPartnerRosterStatus({
          partnerId: p.partnerId,
          sortedConversations: props.sortedConversations,
          activeConversationId: props.activeConversationId,
          activeTurnsByScope: props.activeTurnsByScope,
          permissionsByConv: props.permissionsByConv,
          messagesByScope: props.messagesByScope,
          lastReadSeqByConv: props.effectiveReadSeqByConv,
        });
        const displayName = getPartnerDisplayName(p.partnerId, props.partners);
        return (
          <RailAvatarItem
            key={p.partnerId}
            label={displayName}
            initial={getPartnerInitial(displayName)}
            active={props.activeNav === 'chat' && st.latestDmId !== null && st.latestDmId === props.activeConversationId}
            dotTone={resolvePartnerRailDot(st)}
            onClick={() => props.onPartnerActivate(p)}
          />
        );
      })}
      {notableGroups.map((g) => renderGroupRailItem(g, props, t('rail.groupPrefix', { title: g.title })))}
    </div>
  );
}

export function SidebarIconRail(props: SidebarIconRailProps) {
  const { t } = useTranslation('sidebar');
  const connDotState =
    props.connectionStatus === 'connected' && props.brokerDegraded ? 'reconnecting' : props.connectionStatus;
  const alert = resolveSidebarSettingsAlert(props.connectionStatus, props.health);
  const settingsDot: RailDotTone | null = alert.hasAlert ? 'thinking' : null;

  return (
    <div className="mbot-sidebar-rail" role="navigation" aria-label={t('rail.navAria')}>
      <div className="mbot-sidebar-rail__top">
        <Tooltip content={props.statusTooltip} side="right">
          <button type="button" className="mbot-rail-emblem-btn" aria-label={props.statusTooltip} onClick={props.onOpenHealth}>
            <span className="mbot-rail-emblem-btn__mark">M</span>
            <span
              className={`mbot-rail-emblem-btn__dot mbot-sidebar-conn-dot--${connDotState}${props.connectionStatus === 'connecting' ? ' mbot-thinking-pulse' : ''}`}
              aria-hidden="true"
            />
          </button>
        </Tooltip>
      </div>
      <RailTopActions {...props} />
      <div className="mbot-sidebar-rail__divider" role="separator" />
      <RailRosterAvatars {...props} />
      <div className="mbot-sidebar-rail__footer">
        <SidebarIconButton
          icon={Settings}
          label={alert.label}
          active={props.activeNav === 'settings'}
          dotTone={settingsDot}
          onClick={props.onToggleSettings}
        />
        <SidebarIconButton
          icon={props.theme === 'light' ? Moon : Sun}
          label={t(props.theme === 'light' ? 'footer.switchDarkTheme' : 'footer.switchLightTheme')}
          onClick={props.onToggleTheme}
        />
        <SidebarIconButton icon={PanelLeftOpen} label={t('rail.expandSidebar')} onClick={props.onExpandSidebar} />
      </div>
    </div>
  );
}
