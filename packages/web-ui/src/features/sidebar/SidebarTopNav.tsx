/**
 * Purpose: Decluttered vertical SidebarTopNav rendering New Chat, Partners Hub, and opt-in sidebarShortcuts.
 * Context: Search is unified in Cmd+K CommandPaletteDialog and the collapsed rail Search icon.
 * Exports/Usage: Export SidebarTopNav and SidebarTopNavProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./SidebarFooterBar.tsx.
 */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Blocks, CirclePlus, Clock, Download, type LucideIcon } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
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
  const { t } = useTranslation('sidebar');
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
          label={row.badgeLabel ?? t('topNav.itemCountAria', { count: row.badgeCount })}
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
      label: i18n.t('sidebar:rail.importSessions'),
      icon: Download,
      active: false,
      badgeCount: props.unimportedCount,
      badgeLabel: i18n.t('sidebar:topNav.unimportedBadgeAria', { count: props.unimportedCount }),
      onClick: props.onOpenImportModal,
    },
    {
      id: 'routines',
      label: i18n.t('sidebar:rail.routines'),
      icon: Clock,
      active: props.activeNav === 'routines',
      onClick: () => props.onSelectNav('routines'),
    },
  ];
  return candidates.filter((row) => visible.has(row.id as 'import-sessions' | 'routines'));
}

export function SidebarTopNav(props: SidebarTopNavProps) {
  const { t } = useTranslation('sidebar');
  const { searchOpenSignal = 0 } = props;
  useEffect(() => {
    if (searchOpenSignal > 0 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mbot:open-command-palette'));
    }
  }, [searchOpenSignal]);

  const newChatRow: NavRowSpec = {
    id: 'new-collab',
    label: t('topNav.newChat'),
    icon: CirclePlus,
    active: props.activeNav === 'chat' && props.activeConversationId === null,
    shortcutHint: '⌘N',
    onClick: props.onNewCollaboration,
  };
  const hubRow: NavRowSpec = {
    id: 'partners-hub',
    label: t('topNav.partnersHub'),
    icon: Blocks,
    active: props.activeNav === 'settings' || props.activeNav === 'partners',
    onClick: () => props.onSelectNav('partners'),
  };
  const shortcutRows = buildOptionalShortcutRows(props);

  return (
    <nav className="mbot-top-nav" aria-label={t('topNav.navAria')}>
      <NavActionRow row={newChatRow} />
      <NavActionRow row={hubRow} />
      <AttentionInboxButton />
      {shortcutRows.map((row) => (
        <NavActionRow key={row.id} row={row} />
      ))}
    </nav>
  );
}
