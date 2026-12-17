/**
 * Purpose: Top-tier collapsible Partners roster section for SidebarPane (expanded compact rows + collapsed 36px avatar strip).
 * Context: Follows Cindy desktop-bot-list-status geometry (40px hit target, 36px circle, 10px corner dot + 2px ring, +N overflow).
 * Exports/Usage: Export PartnersRosterSection and PartnersRosterSectionProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./sidebarSelectors.ts.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Plus, SlidersHorizontal, Sparkles } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { CreatePartnerDialog } from '../partners/CreatePartnerDialog.tsx';
import { openPartnerSettingsDrawer, requestPartnerSettingsNavigation } from '../partners/partnerNavTarget.ts';
import { showToast, Tooltip } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import { useMobileNav } from './mobileNavContext.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConversationRecord,
  PermissionTicketRecord,
  RegisteredPartnerRecord,
  ScopeKey,
  WorkbenchNavTab,
} from '../../types/index.ts';
import {
  getPartnerDisplayName,
  getPartnerRosterStatus,
  type PartnerRosterStatus,
} from './sidebarSelectors.ts';
import {
  DEFAULT_PARTNER_SORT_BY,
  PARTNER_SORT_OPTIONS,
  setPartnerSortBy,
  sortPartnerRosterItems,
  useSidebarSectionSort,
  type PartnerSortBy,
} from './sidebarSectionSort.ts';
import { SectionSortMenu } from './SectionSortMenu.tsx';

export interface PartnersRosterSectionProps {
  partners: readonly RegisteredPartnerRecord[];
  collapsed: boolean;
  sidebarWidth: number;
  searchQuery: string;
  activeNav: WorkbenchNavTab;
  activeConversationId: string | null;
  sortedConversations: readonly ConversationRecord[];
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  effectiveReadSeqByConv: Record<string, number>;
  partnerSortBy?: PartnerSortBy;
  onChangePartnerSortBy?: (sortBy: PartnerSortBy) => void;
  onCreatePartner?: () => void;
  onToggleCollapsed: (collapsed: boolean) => void;
  onActivatePartner: (partner: RegisteredPartnerRecord) => void;
}

type StripDotKind = 'awaiting' | 'thinking' | 'ok' | null;

interface PartnerWithStatus {
  partner: RegisteredPartnerRecord;
  status: PartnerRosterStatus;
}

interface StripAvatarHitProps {
  label: string;
  avatarText?: string;
  avatarNode?: ReactNode;
  moreStyle?: boolean;
  selected?: boolean;
  dot: StripDotKind;
  onClick: () => void;
}

interface CollapsedPartnerStripProps {
  items: readonly PartnerWithStatus[];
  sidebarWidth: number;
  activeNav: WorkbenchNavTab;
  activeConversationId: string | null;
  onActivatePartner: (partner: RegisteredPartnerRecord) => void;
  onExpand: () => void;
}

function resolveStatusDot(status: PartnerRosterStatus): StripDotKind {
  if (status.pendingPermissionCount > 0) return 'awaiting';
  if (status.isThinkingInDm) return 'thinking';
  if (status.unreadDmCount > 0) return 'ok';
  return null;
}

function aggregateOverflowDot(statuses: readonly PartnerRosterStatus[]): StripDotKind {
  if (statuses.some((s) => s.pendingPermissionCount > 0)) return 'awaiting';
  if (statuses.some((s) => s.isThinkingInDm)) return 'thinking';
  if (statuses.some((s) => s.unreadDmCount > 0)) return 'ok';
  return null;
}

function StripAvatarHit(props: StripAvatarHitProps) {
  const dotClass = props.dot
    ? `mbot-partner-strip__dot mbot-partner-strip__dot--${props.dot}${props.dot === 'thinking' ? ' mbot-thinking-pulse' : ''}`
    : '';
  return (
    <Tooltip content={props.label} side="bottom">
      <button
        type="button"
        role="listitem"
        aria-label={props.label}
        aria-current={props.selected ? 'true' : undefined}
        className={`mbot-partner-strip__hit${props.selected ? ' mbot-partner-strip__hit--selected' : ''}`}
        onClick={props.onClick}
      >
        <span className={`mbot-partner-strip__avatar${props.moreStyle ? ' mbot-partner-strip__avatar--more' : ''}`}>
          {props.avatarNode ?? props.avatarText}
        </span>
        {props.dot ? <span className={dotClass} aria-hidden="true" /> : null}
      </button>
    </Tooltip>
  );
}

function CollapsedPartnerStrip(props: CollapsedPartnerStripProps) {
  const { t } = useTranslation('sidebar');
  const maxSlots = Math.max(3, Math.floor((props.sidebarWidth - 24) / 44));
  const hasOverflow = props.items.length > maxSlots;
  const visibleCount = hasOverflow ? Math.max(2, maxSlots - 1) : props.items.length;
  const visibleItems = props.items.slice(0, visibleCount);
  const hiddenItems = props.items.slice(visibleCount);

  return (
    <div className="mbot-partner-strip" role="list" aria-label={t('partners.stripAria')}>
      {visibleItems.map(({ partner, status }) => {
        const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
        return (
          <StripAvatarHit
            key={partner.partnerId}
            label={displayName}
            avatarNode={<EntityAvatar id={partner.partnerId} name={displayName} avatar={partner.avatar} avatarColor={partner.avatarColor} size="strip" />}
            selected={props.activeNav === 'chat' && status.latestDmId !== null && status.latestDmId === props.activeConversationId}
            dot={resolveStatusDot(status)}
            onClick={() => props.onActivatePartner(partner)}
          />
        );
      })}
      {hasOverflow ? (
        <StripAvatarHit
          label={t('partners.expandMore', { count: hiddenItems.length })}
          avatarText={`+${hiddenItems.length}`}
          moreStyle
          dot={aggregateOverflowDot(hiddenItems.map((x) => x.status))}
          onClick={props.onExpand}
        />
      ) : null}
    </div>
  );
}

function ExpandedPartnerRow({ item, selected, onActivate }: { item: PartnerWithStatus; selected: boolean; onActivate: () => void }) {
  const { t } = useTranslation('sidebar');
  const { partner, status } = item;
  const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
  const dot = resolveStatusDot(status);
  return (
    <div className={`mbot-partner-row-wrap${selected ? ' mbot-partner-row-wrap--selected' : ''}`} role="listitem">
      <button
        type="button"
        aria-current={selected ? 'true' : undefined}
        className={`mbot-partner-row${selected ? ' mbot-partner-row--selected' : ''}`}
        onClick={onActivate}
      >
        <EntityAvatar
          id={partner.partnerId}
          name={displayName}
          avatar={partner.avatar}
          avatarColor={partner.avatarColor}
          size="sm"
          className="mbot-partner-row__avatar"
        />
        <span className="mbot-partner-row__name">{displayName}</span>
        {status.isThinkingInDm ? (
          <span className="mbot-partner-row__thinking mbot-thinking-pulse">
            <Sparkles size={11} aria-hidden="true" />
            <span>{t('partners.working')}</span>
          </span>
        ) : dot && dot !== 'thinking' ? (
          <span className={`mbot-inline-status-dot mbot-inline-status-dot--${dot}`} aria-hidden="true" />
        ) : null}
      </button>
      <button
        type="button"
        className="mbot-partner-row__config-btn"
        aria-label={t('partners.configurePartner', { name: displayName })}
        title={t('partners.configurePartner', { name: displayName })}
        data-testid={`partner-config-btn-${partner.partnerId}`}
        onClick={() => requestPartnerSettingsNavigation(partner.partnerId)}
      >
        <SlidersHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

function buildSortedPartnerItems(props: PartnersRosterSectionProps, sortBy: PartnerSortBy): PartnerWithStatus[] {
  const rawItems: PartnerWithStatus[] = props.partners.map((p) => ({
    partner: p,
    status: getPartnerRosterStatus({
      partnerId: p.partnerId,
      sortedConversations: props.sortedConversations,
      activeConversationId: props.activeConversationId,
      activeTurnsByScope: props.activeTurnsByScope,
      permissionsByConv: props.permissionsByConv,
      messagesByScope: props.messagesByScope,
      lastReadSeqByConv: props.effectiveReadSeqByConv,
    }),
  }));
  return sortPartnerRosterItems({
    items: rawItems,
    sortBy,
    allPartners: props.partners,
    sortedConversations: props.sortedConversations,
    messagesByScope: props.messagesByScope,
  });
}

function PartnersRosterHeader(props: {
  readonly count: number;
  readonly collapsed: boolean;
  readonly sortBy: PartnerSortBy;
  readonly onChangeSortBy: (sortBy: PartnerSortBy) => void;
  readonly onCreatePartner: () => void;
  readonly onToggleCollapsed: (collapsed: boolean) => void;
}) {
  const { t } = useTranslation('sidebar');
  const ChevronIcon = props.collapsed ? ChevronRight : ChevronDown;
  return (
    <div className="mbot-partners-header">
      <button
        type="button"
        className="mbot-section-header mbot-partners-header__toggle"
        aria-expanded={!props.collapsed}
        onClick={() => props.onToggleCollapsed(!props.collapsed)}
      >
        <span className="mbot-section-header__title">{t('partners.sectionTitle')}</span>
        <span className="mbot-section-header__count">{props.count}</span>
        <ChevronIcon size={13} strokeWidth={1.8} className="mbot-section-header__chevron" aria-hidden="true" />
      </button>
      <SectionSortMenu
        sectionLabel={t('partners.sectionTitle')}
        options={PARTNER_SORT_OPTIONS}
        value={props.sortBy}
        defaultValue={DEFAULT_PARTNER_SORT_BY}
        onChange={props.onChangeSortBy}
        testId="partners-sort-btn"
      />
      <button
        type="button"
        className="mbot-partners-header__action"
        aria-label={t('partners.createPartner')}
        title={t('partners.createPartner')}
        data-testid="partners-add-btn"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); props.onCreatePartner(); }}
      >
        <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

function PartnersRosterBody({ props, items }: { readonly props: PartnersRosterSectionProps; readonly items: readonly PartnerWithStatus[] }) {
  const { t } = useTranslation('sidebar');
  if (items.length === 0) {
    return <p className="mbot-quiet-empty">{t(props.searchQuery.trim() ? 'partners.emptyFiltered' : 'partners.emptyAll')}</p>;
  }
  if (props.collapsed) {
    return (
      <CollapsedPartnerStrip
        items={items} sidebarWidth={props.sidebarWidth} activeNav={props.activeNav}
        activeConversationId={props.activeConversationId} onActivatePartner={props.onActivatePartner}
        onExpand={() => props.onToggleCollapsed(false)}
      />
    );
  }
  return (
    <div className="mbot-partner-rows" role="list">
      {items.map((e) => (
        <ExpandedPartnerRow
          key={e.partner.partnerId} item={e}
          selected={props.activeNav === 'chat' && e.status.latestDmId !== null && e.status.latestDmId === props.activeConversationId}
          onActivate={() => props.onActivatePartner(e.partner)}
        />
      ))}
    </div>
  );
}

export function PartnersRosterSection(props: PartnersRosterSectionProps) {
  const { t } = useTranslation('sidebar');
  const [createOpen, setCreateOpen] = useState(false);
  const { isMobile, closeMobileSidebar } = useMobileNav();
  const sectionSort = useSidebarSectionSort();
  const activeSortBy = props.partnerSortBy ?? sectionSort.partnerSortBy;
  const handleSortChange = props.onChangePartnerSortBy ?? setPartnerSortBy;
  const items = buildSortedPartnerItems(props, activeSortBy);
  const handleCreatePartner = (): void => {
    if (isMobile) closeMobileSidebar();
    if (props.onCreatePartner) props.onCreatePartner();
    else setCreateOpen(true);
  };
  const handlePartnerCreated = (partnerId: string): void => {
    setCreateOpen(false);
    openPartnerSettingsDrawer(partnerId);
    showToast({ kind: 'success', title: i18n.t('sidebar:partners.createdToast', { name: resolvePartnerDisplayName(partnerId, daemonStore.getState().partners) }) });
  };

  return (
    <section className="mbot-roster-section" aria-label={t('partners.sectionAria')}>
      <PartnersRosterHeader
        count={items.length}
        collapsed={props.collapsed}
        sortBy={activeSortBy}
        onChangeSortBy={handleSortChange}
        onCreatePartner={handleCreatePartner}
        onToggleCollapsed={props.onToggleCollapsed}
      />
      <PartnersRosterBody props={props} items={items} />
      {createOpen ? (
        <CreatePartnerDialog
          open
          cloneSource={null}
          onClose={() => setCreateOpen(false)}
          onCreated={handlePartnerCreated}
        />
      ) : null}
    </section>
  );
}
