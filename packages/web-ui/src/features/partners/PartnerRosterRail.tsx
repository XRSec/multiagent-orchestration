/**
 * Purpose: Left master roster rail for Cindy-style 2-pane Partner Settings view.
 * Context: Provides search filtering, 全部/核心/内置/自定义 category pills, pastel avatars, quick "+ 新建伙伴" trigger, hot reload, and hover/focus-visible partner chat launch.
 * Exports/Usage: Export PartnerRosterRail and PartnerRosterRailProps from './PartnerRosterRail.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../chat/TrajectoryTree.tsx, ../sidebar/sidebarSelectors.ts, ./partnerRosterModel.ts, ./partnerRosterRail.css.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { Badge, Button, Input, Tooltip } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { CatalogModelEntry, RegisteredPartnerRecord, SmartRouteRecord } from '../../types/index.ts';
import { getPartnerAvatarStyle } from '../chat/TrajectoryTree.tsx';
import { EntityAvatar } from '../avatar/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import { formatCatalogOrRouteLabel } from './partnerSettingsModel.ts';
import {
  PARTNER_ROSTER_FILTER_OPTIONS,
  countPartnerCategories,
  filterPartnerRoster,
  type PartnerRosterCategory,
} from './partnerRosterModel.ts';
import './partnerRosterRail.css';

export interface PartnerRosterRailProps {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly totalCount: number;
  readonly selectedId: string | null;
  readonly searchQuery: string;
  readonly reloading: boolean;
  readonly startingChatId?: string | null;
  readonly category?: PartnerRosterCategory;
  readonly categoryCounts?: Readonly<Record<PartnerRosterCategory, number>>;
  readonly bundledPartnerIds?: ReadonlySet<string>;
  readonly deletedBundledCount?: number;
  readonly onCategoryChange?: (next: PartnerRosterCategory) => void;
  readonly onSearchChange: (next: string) => void;
  readonly onSelectPartner: (partnerId: string) => void;
  readonly onCreatePartner: () => void;
  readonly onReload: () => void;
  readonly onRestoreBundled?: () => void;
  readonly onOpenDeletedBundled?: () => void;
  readonly onOpenDedicatedChat: (partner: RegisteredPartnerRecord) => void;
}

function formatPartnerRowMeta(
  partner: RegisteredPartnerRecord,
  smartRoutes: readonly SmartRouteRecord[],
  modelsCatalog: readonly CatalogModelEntry[],
): string {
  const harnessTag = partner.defaultHarness === 'claude-code' ? 'Claude' : 'AGY';
  const resolvedModel = formatCatalogOrRouteLabel(partner.defaultModel ?? partner.model, { smartRoutes, modelsCatalog });
  if (resolvedModel) return `${resolvedModel} · ${harnessTag}`;
  const isDefault = isDefaultPartnerId(partner.partnerId);
  const roleOrTier = partner.modelTier !== 'inherit'
    ? partner.modelTier
    : partner.description.trim() || `@${isDefault ? 'default' : partner.partnerId}`;
  return `${harnessTag} · ${roleOrTier}`;
}

function PartnerRailRowMeta({
  partner,
  displayName,
  subText,
}: {
  readonly partner: RegisteredPartnerRecord;
  readonly displayName: string;
  readonly subText: string;
}) {
  const { t } = useTranslation('partners');
  const isDefault = isDefaultPartnerId(partner.partnerId);
  return (
    <>
      <span className="mbot-partner-row__avatar" style={getPartnerAvatarStyle(partner.partnerId)} aria-hidden="true">
        <EntityAvatar
          id={partner.partnerId}
          name={displayName}
          avatar={partner.avatar}
          avatarColor={partner.avatarColor}
          size="sm"
          className="mbot-partner-row__entity-avatar"
        />
      </span>
      <span className="mbot-partner-row__body">
        <span className="mbot-partner-row__top">
          <span className="mbot-partner-row__name">{displayName}</span>
          {isDefault ? <Badge tone="accent" size="xs">{t('card.defaultBadge')}</Badge> : null}
          {partner.guideOnly ? <Badge tone="outline" size="xs">{t('roster.guideOnlyBadge')}</Badge> : null}
        </span>
        <span className="mbot-partner-row__sub">{subText}</span>
      </span>
    </>
  );
}

function PartnerRailRowChatBtn({
  displayName,
  startingChat,
  onOpenChat,
}: {
  readonly displayName: string;
  readonly startingChat: boolean;
  readonly onOpenChat: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <Tooltip content={t('roster.chatTooltip', { name: displayName })}>
      <button
        type="button"
        className="mbot-partner-row__chat"
        aria-label={t('roster.chatAria', { name: displayName })}
        disabled={startingChat}
        onClick={onOpenChat}
      >
        <MessageSquare size={13} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

function PartnerRailRow({
  partner,
  smartRoutes,
  modelsCatalog,
  selected,
  startingChat,
  onSelect,
  onOpenChat,
}: {
  readonly partner: RegisteredPartnerRecord;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly modelsCatalog: readonly CatalogModelEntry[];
  readonly selected: boolean;
  readonly startingChat: boolean;
  readonly onSelect: () => void;
  readonly onOpenChat: () => void;
}) {
  const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
  const subText = formatPartnerRowMeta(partner, smartRoutes, modelsCatalog);
  return (
    <div className={`mbot-partner-row${selected ? ' mbot-partner-row--selected' : ''}`} role="listitem">
      <button
        type="button"
        className="mbot-partner-row__main"
        aria-current={selected ? 'true' : undefined}
        title={partner.description.trim() || displayName}
        onClick={onSelect}
      >
        <PartnerRailRowMeta partner={partner} displayName={displayName} subText={subText} />
      </button>
      {!partner.guideOnly ? (
        <PartnerRailRowChatBtn displayName={displayName} startingChat={startingChat} onOpenChat={onOpenChat} />
      ) : null}
    </div>
  );
}

function RosterFilterPills({
  activeCategory,
  counts,
  onSelectCategory,
}: {
  readonly activeCategory: PartnerRosterCategory;
  readonly counts: Readonly<Record<PartnerRosterCategory, number>>;
  readonly onSelectCategory: (next: PartnerRosterCategory) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partners-rail__filters" role="tablist" aria-label={t('roster.filterAria')}>
      {PARTNER_ROSTER_FILTER_OPTIONS.map((opt) => {
        const active = activeCategory === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`partner-filter-${opt.id}`}
            className={`mbot-partners-filter-pill${active ? ' mbot-partners-filter-pill--active' : ''}`}
            onClick={() => onSelectCategory(opt.id)}
          >
            <span>{opt.label}</span>
            <span className="mbot-partners-filter-pill__count">{counts[opt.id]}</span>
          </button>
        );
      })}
    </div>
  );
}

function RosterHeaderActions({
  reloading,
  onReload,
  onRestoreBundled,
}: {
  readonly reloading: boolean;
  readonly onReload: () => void;
  readonly onRestoreBundled?: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partners-rail__header-actions">
      <Tooltip content={t('roster.restoreBundledTooltip')}>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="restore-bundled-partners-btn"
          aria-label={t('roster.restoreBundledAria')}
          onClick={onRestoreBundled}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span>{t('roster.restoreBundled')}</span>
        </Button>
      </Tooltip>
      <Tooltip content={t('roster.reloadTooltip')}>
        <Button type="button" variant="ghost" size="xs" iconOnly loading={reloading} aria-label={t('roster.reloadAria')} onClick={onReload}>
          {!reloading ? <RefreshCw size={13} /> : null}
        </Button>
      </Tooltip>
    </div>
  );
}

function RosterSearchInput({
  searchQuery,
  onSearchChange,
}: {
  readonly searchQuery: string;
  readonly onSearchChange: (next: string) => void;
}) {
  const { t } = useTranslation('partners');
  const clearBtn = searchQuery ? (
    <Button variant="ghost" size="xs" iconOnly aria-label={t('roster.clearSearchAria')} onClick={() => onSearchChange('')}>
      <X size={12} />
    </Button>
  ) : null;
  return (
    <Input
      size="sm"
      value={searchQuery}
      placeholder={t('roster.searchPlaceholder')}
      aria-label={t('roster.searchAria')}
      leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />}
      trailing={clearBtn}
      onChange={(e) => onSearchChange(e.target.value)}
    />
  );
}

interface RosterRailHeaderProps {
  readonly totalCount: number;
  readonly searchQuery: string;
  readonly reloading: boolean;
  readonly activeCategory: PartnerRosterCategory;
  readonly counts: Readonly<Record<PartnerRosterCategory, number>>;
  readonly onCategoryChange: (next: PartnerRosterCategory) => void;
  readonly onSearchChange: (next: string) => void;
  readonly onReload: () => void;
  readonly onRestoreBundled?: () => void;
}

function RosterRailHeader(p: RosterRailHeaderProps) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partners-rail__header">
      <div className="mbot-partners-rail__title-row">
        <div className="mbot-partners-rail__title-wrap">
          <h2 className="mbot-partners-rail__title">{t('roster.title')}</h2>
          <Badge tone="neutral" size="xs" mono>{p.totalCount}</Badge>
        </div>
        <RosterHeaderActions reloading={p.reloading} onReload={p.onReload} onRestoreBundled={p.onRestoreBundled} />
      </div>
      <RosterSearchInput searchQuery={p.searchQuery} onSearchChange={p.onSearchChange} />
      <RosterFilterPills activeCategory={p.activeCategory} counts={p.counts} onSelectCategory={p.onCategoryChange} />
    </div>
  );
}

function RosterRailList({
  partners,
  totalCount,
  selectedId,
  startingChatId,
  smartRoutes,
  modelsCatalog,
  onSelectPartner,
  onOpenDedicatedChat,
}: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly totalCount: number;
  readonly selectedId: string | null;
  readonly startingChatId?: string | null;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly modelsCatalog: readonly CatalogModelEntry[];
  readonly onSelectPartner: (partnerId: string) => void;
  readonly onOpenDedicatedChat: (partner: RegisteredPartnerRecord) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partners-rail__list" role="list">
      {partners.length === 0 ? (
        <div className="mbot-partners-rail__empty">{totalCount === 0 ? t('roster.emptyRegistered') : t('roster.emptyFiltered')}</div>
      ) : (
        partners.map((partner) => (
          <PartnerRailRow
            key={partner.partnerId}
            smartRoutes={smartRoutes}
            modelsCatalog={modelsCatalog}
            partner={partner}
            selected={partner.partnerId === selectedId}
            startingChat={startingChatId === partner.partnerId}
            onSelect={() => onSelectPartner(partner.partnerId)}
            onOpenChat={() => onOpenDedicatedChat(partner)}
          />
        ))
      )}
    </div>
  );
}

function RosterRailFooter({
  deletedBundledCount = 0,
  onCreatePartner,
  onOpenDeletedBundled,
}: {
  readonly deletedBundledCount?: number;
  readonly onCreatePartner: () => void;
  readonly onOpenDeletedBundled?: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partners-rail__footer">
      {onOpenDeletedBundled ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="deleted-bundled-partners-btn"
          style={{ width: '100%', justifyContent: 'space-between' }}
          onClick={onOpenDeletedBundled}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t('roster.deletedBundled')}</span>
          </span>
          {deletedBundledCount > 0 ? <Badge tone="warn" size="xs" mono>{deletedBundledCount}</Badge> : null}
        </Button>
      ) : null}
      <Button type="button" variant="secondary" size="sm" style={{ width: '100%' }} onClick={onCreatePartner}>
        <Plus size={14} aria-hidden="true" />
        <span>{t('roster.createPartner')}</span>
      </Button>
    </div>
  );
}

function useRosterCategoryState(props: PartnerRosterRailProps) {
  const [localCategory, setLocalCategory] = useState<PartnerRosterCategory>('all');
  const isControlled = props.onCategoryChange !== undefined;
  const activeCategory = props.category ?? localCategory;
  const onCategoryChange = props.onCategoryChange ?? setLocalCategory;

  const counts = useMemo(
    () => props.categoryCounts ?? countPartnerCategories(props.partners, props.bundledPartnerIds),
    [props.categoryCounts, props.partners, props.bundledPartnerIds],
  );
  const visiblePartners = useMemo(
    () => (isControlled ? props.partners : filterPartnerRoster(props.partners, { query: '', category: activeCategory, bundledIds: props.bundledPartnerIds })),
    [isControlled, props.partners, activeCategory, props.bundledPartnerIds],
  );
  return { activeCategory, onCategoryChange, counts, visiblePartners };
}

export function PartnerRosterRail(props: PartnerRosterRailProps) {
  const { t } = useTranslation('partners');
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const state = useRosterCategoryState(props);

  return (
    <aside className="mbot-partners-rail" aria-label={t('roster.navAria')}>
      <RosterRailHeader
        totalCount={props.totalCount}
        searchQuery={props.searchQuery}
        reloading={props.reloading}
        activeCategory={state.activeCategory}
        counts={state.counts}
        onCategoryChange={state.onCategoryChange}
        onSearchChange={props.onSearchChange}
        onReload={props.onReload}
        onRestoreBundled={props.onRestoreBundled}
      />
      <RosterRailList
        partners={state.visiblePartners}
        totalCount={props.totalCount}
        selectedId={props.selectedId}
        startingChatId={props.startingChatId}
        smartRoutes={smartRoutes}
        modelsCatalog={modelsCatalog}
        onSelectPartner={props.onSelectPartner}
        onOpenDedicatedChat={props.onOpenDedicatedChat}
      />
      <RosterRailFooter
        deletedBundledCount={props.deletedBundledCount}
        onCreatePartner={props.onCreatePartner}
        onOpenDeletedBundled={props.onOpenDeletedBundled}
      />
    </aside>
  );
}
