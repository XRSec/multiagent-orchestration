/**
 * Purpose: Decluttered vertical SidebarTopNav rendering New Chat, Partners Hub, and opt-in sidebarShortcuts.
 * Context: Search is unified in Cmd+K CommandPaletteDialog and the collapsed rail Search icon.
 * Exports/Usage: Export SidebarTopNav and SidebarTopNavProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./SidebarFooterBar.tsx.
 */
import { useEffect } from 'react';
import { Blocks, CirclePlus, Clock, Download, type LucideIcon } from 'lucide-react';
import { CountBadge } from '../../components/ui/index.ts';
import { AttentionInboxButton } from '../attention/index.ts';
import type { SidebarShortcutsConfig, WorkbenchNavTab } from '../../types/index.ts';
import { resolveVisibleSidebarShortcuts } from './SidebarFooterBar.tsx';

export interface SidebarTopNavProps {
  activeNav: WorkbenchNavTab;
  activeConversationId: string | null;
  searchQuery?: string;
  unimportedCount: number;
  shortcuts?: SidebarShortcutsConfig;
  searchOpenSignal?: number;
  onNewCollaboration: () => void;
  onSearchQueryChange?: (query: string) => void;
  onOpenImportModal: () => void;
  onSelectNav: (tab: WorkbenchNavTab) => void;
}

interface NavRowSpec {
  id: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  shortcutHint?: string;
  badgeCount?: number;
  badgeLabel?: string;
  onClick: () => void;
}

function NavActionRow({ row }: { row: NavRowSpec }) {
  const Icon = row.icon;
  const classes = row.active ? 'mbot-nav-row mbot-nav-row--active' : 'mbot-nav-row';
  return (
    <button
      type="button"
      className={classes}
      aria-label={row.label}
      aria-current={row.active ? 'page' : undefined}
      onClick={row.onClick}
    >
      <Icon size={15} strokeWidth={1.8} className="mbot-nav-row__icon" aria-hidden="true" />
      <span className="mbot-nav-row__label">{row.label}</span>
      {row.shortcutHint ? <kbd className="mbot-nav-row__kbd">{row.shortcutHint}</kbd> : null}
      {row.badgeCount && row.badgeCount > 0 ? (
        <CountBadge
          count={row.badgeCount}
          label={row.badgeLabel ?? `${row.badgeCount} 项`}
          className="mbot-nav-row__badge"
        />
      ) : null}
    </button>
  );
}

function buildOptionalShortcutRows(props: SidebarTopNavProps): NavRowSpec[] {
  const visible = new Set(resolveVisibleSidebarShortcuts(props.shortcuts));
  const candidates: NavRowSpec[] = [
    {
      id: 'import-sessions',
      label: '导入会话',
      icon: Download,
      active: false,
      badgeCount: props.unimportedCount,
      badgeLabel: `${props.unimportedCount} 个未导入外部会话`,
      onClick: props.onOpenImportModal,
    },
    {
      id: 'routines',
      label: '定时任务',
      icon: Clock,
      active: props.activeNav === 'routines',
      onClick: () => props.onSelectNav('routines'),
    },
  ];
  return candidates.filter((row) => visible.has(row.id as 'import-sessions' | 'routines'));
}

export function SidebarTopNav(props: SidebarTopNavProps) {
  const { searchOpenSignal = 0 } = props;
  useEffect(() => {
    if (searchOpenSignal > 0 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mbot:open-command-palette'));
    }
  }, [searchOpenSignal]);

  const newChatRow: NavRowSpec = {
    id: 'new-collab',
    label: '新建对话',
    icon: CirclePlus,
    active: props.activeNav === 'chat' && props.activeConversationId === null,
    shortcutHint: '⌘N',
    onClick: props.onNewCollaboration,
  };
  const hubRow: NavRowSpec = {
    id: 'partners-hub',
    label: '伙伴与能力中心',
    icon: Blocks,
    active: props.activeNav === 'settings' || props.activeNav === 'partners',
    onClick: () => props.onSelectNav('partners'),
  };
  const shortcutRows = buildOptionalShortcutRows(props);

  return (
    <nav className="mbot-top-nav" aria-label="工作台主导航">
      <NavActionRow row={newChatRow} />
      <NavActionRow row={hubRow} />
      <AttentionInboxButton />
      {shortcutRows.map((row) => (
        <NavActionRow key={row.id} row={row} />
      ))}
    </nav>
  );
}
