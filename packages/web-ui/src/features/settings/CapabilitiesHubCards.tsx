/**
 * Purpose: Modular header, capability cards, source sub-filter bar, and grouped grid body for CapabilitiesHubSection.
 * Context: Extracted from CapabilitiesHubForms.tsx and CapabilitiesHubSection.tsx to keep every module <= 400 lines with CC <= 10.
 * Exports/Usage: Export CapabilitiesHeader, AbstractCapabilityCard, SkillSourceSubfilterBar, CapabilitiesGridBody, and SkillSourceFilter.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../components/ui/index.ts, ./capabilitiesModel.ts.
 */
import { useTranslation } from 'react-i18next';
import {
  Cpu,
  Download,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  ScanSearch,
  Server,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { Badge, Button, Tooltip, type BadgeTone } from '../../components/ui/index.ts';
import type { DiscoveredSkillSource, SkillUpdateStatus } from '../../types/index.ts';
import type { AbstractCapabilityItem, CapabilityKind } from './capabilitiesModel.ts';

export type SkillSourceFilter = 'all' | DiscoveredSkillSource;

const SKILL_SOURCE_TONE: Record<DiscoveredSkillSource, BadgeTone> = {
  'gemini-native': 'thinking',
  workspace: 'info',
  mbot: 'ok',
  'bot-pool': 'info',
  partner: 'neutral',
};

function KindIcon({ kind, size = 15 }: { readonly kind: CapabilityKind; readonly size?: number }) {
  if (kind === 'skill') return <Sparkles size={size} aria-hidden="true" />;
  if (kind === 'mcp') return <Server size={size} aria-hidden="true" />;
  return <Cpu size={size} aria-hidden="true" />;
}

export function formatCardSubtitle(item: AbstractCapabilityItem): string {
  if (item.kind === 'skill') return `/${item.id}`;
  if (item.kind === 'mcp') return item.endpointOrPath || item.metaTag;
  return `@${item.id}`;
}

export function CapabilitiesHeader({
  loading,
  importing,
  checkingUpdates,
  onRefresh,
  onCheckSkillUpdates,
  onScanImport,
  onNewSkill,
  onNewMcp,
}: {
  readonly loading: boolean;
  readonly importing: boolean;
  readonly checkingUpdates?: boolean;
  readonly onRefresh: () => void;
  readonly onCheckSkillUpdates?: () => void;
  readonly onScanImport: () => void;
  readonly onNewSkill: () => void;
  readonly onNewMcp: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <header className="mbot-cap-header">
      <div className="mbot-cap-header__title-wrap">
        <h2 className="mbot-cap-header__title">{t('capabilities.header.title')}</h2>
        <p className="mbot-cap-header__sub">{t('capabilities.header.subtitle')}</p>
      </div>
      <div className="mbot-cap-actions">
        <Tooltip content={t('capabilities.header.refreshTooltip')}>
          <Button variant="ghost" size="sm" iconOnly loading={loading} aria-label={t('capabilities.header.refreshAria')} onClick={onRefresh}>
            {!loading ? <RefreshCw size={14} /> : null}
          </Button>
        </Tooltip>
        {onCheckSkillUpdates ? (
          <Button variant="secondary" size="sm" loading={Boolean(checkingUpdates)} data-testid="capabilities-check-updates-btn" onClick={onCheckSkillUpdates}>
            {!checkingUpdates ? <RefreshCw size={13} /> : null}<span>{t('capabilities.header.checkUpdatesBtn')}</span>
          </Button>
        ) : null}
        <Button variant="secondary" size="sm" loading={importing} onClick={onScanImport}>
          <ScanSearch size={13} /><span>{t('capabilities.header.scanImportBtn')}</span>
        </Button>
        <Button variant="secondary" size="sm" onClick={onNewMcp}>
          <Server size={13} /><span>{t('capabilities.header.newMcpBtn')}</span>
        </Button>
        <Button variant="cta" size="sm" onClick={onNewSkill}>
          <Plus size={13} /><span>{t('capabilities.header.newSkillBtn')}</span>
        </Button>
      </div>
    </header>
  );
}

function SkillSourceBadge({ item }: { readonly item: AbstractCapabilityItem }) {
  const { t } = useTranslation('settings');
  if (item.skillSource === 'mbot') {
    return (
      <>
        <Badge tone="ok" size="xs">{item.sourceBadge ?? 'MBot'}</Badge>
        <Badge tone="outline" size="xs">{t('capabilities.card.globalBadge')}</Badge>
      </>
    );
  }
  if (item.skillSource === 'bot-pool') {
    return <Badge tone="info" size="xs">{item.sourceBadge ?? t('capabilities.card.botPoolDefaultBadge')}</Badge>;
  }
  const isExternal = Boolean(item.skillSource);
  const sourceEl = item.sourceBadge && item.skillSource ? (
    <Badge tone={SKILL_SOURCE_TONE[item.skillSource]} size="xs">{item.sourceBadge}</Badge>
  ) : null;
  if (!isExternal) return sourceEl;
  const stateEl = item.imported
    ? <Badge tone="ok" size="xs">{t('capabilities.card.importedBadge')}</Badge>
    : item.readOnly ? <Badge tone="outline" size="xs">{t('capabilities.card.readOnlyBadge')}</Badge> : null;
  return <>{sourceEl}{stateEl}</>;
}

function SkillUpdateStatusBadge({ id, status }: { readonly id: string; readonly status?: SkillUpdateStatus }) {
  const { t } = useTranslation('settings');
  if (status === 'update-available') {
    return <Badge tone="warn" size="xs" data-testid={`skill-update-badge-${id}`}>{t('capabilities.card.updateAvailable')}</Badge>;
  }
  if (status === 'local-modified') return <Badge tone="info" size="xs">{t('capabilities.card.localModified')}</Badge>;
  if (status === 'source-missing') return <Badge tone="danger" size="xs">{t('capabilities.card.sourceMissing')}</Badge>;
  return null;
}

function CapabilityCardBadges({ item }: { readonly item: AbstractCapabilityItem }) {
  const { t } = useTranslation('settings');
  if (item.kind === 'skill') {
    return (
      <div className="mbot-cap-card__badges">
        <SkillSourceBadge item={item} />
        <SkillUpdateStatusBadge id={item.id} status={item.updateStatus} />
      </div>
    );
  }
  const isMcp = item.kind === 'mcp';
  return (
    <div className="mbot-cap-card__badges">
      <Badge tone={isMcp ? 'info' : 'neutral'} size="xs" mono={isMcp}>
        {isMcp ? item.metaTag : t('capabilities.card.builtinManaged')}
      </Badge>
    </div>
  );
}

export interface CapabilityCardActionProps {
  readonly item: AbstractCapabilityItem;
  readonly importingKey?: string | null;
  readonly syncingSkillId?: string | null;
  readonly onInspect: (item: AbstractCapabilityItem) => void;
  readonly onEdit: (item: AbstractCapabilityItem) => void;
  readonly onDelete: (item: AbstractCapabilityItem) => void;
  readonly onImportDiscoveredSkill?: (item: AbstractCapabilityItem) => void;
  readonly onSyncSkillUpdate?: (item: AbstractCapabilityItem) => void;
}

function CapabilityCardActions({
  item, importingKey, syncingSkillId, onInspect, onEdit, onDelete, onImportDiscoveredSkill, onSyncSkillUpdate,
}: CapabilityCardActionProps) {
  const { t } = useTranslation('settings');
  if (item.readOnly) {
    return (
      <div className="mbot-cap-actions">
        <Button type="button" variant="ghost" size="xs" onClick={() => onInspect(item)}>
          <Info size={12} /><span>{t('capabilities.card.detailsBtn')}</span>
        </Button>
        {item.canImport && onImportDiscoveredSkill ? (
          <Button type="button" variant="secondary" size="xs" loading={importingKey === item.key} onClick={() => onImportDiscoveredSkill(item)}>
            <Download size={12} /><span>{t('capabilities.card.importToMbotBtn')}</span>
          </Button>
        ) : null}
      </div>
    );
  }
  const canSync = item.kind === 'skill' && item.updateStatus === 'update-available' && Boolean(onSyncSkillUpdate);
  return (
    <div className="mbot-cap-actions">
      {canSync ? (
        <Button type="button" variant="cta" size="xs" loading={syncingSkillId === item.id} data-testid={`skill-sync-update-btn-${item.id}`} onClick={() => onSyncSkillUpdate?.(item)}>
          <Download size={12} /><span>{t('capabilities.card.updateBtn')}</span>
        </Button>
      ) : null}
      <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(item)}><Pencil size={12} /><span>{t('capabilities.card.configBtn')}</span></Button>
      <Button type="button" variant="ghost" size="xs" onClick={() => onDelete(item)} aria-label={t('capabilities.card.removeAria', { name: item.name })}><Trash2 size={12} /><span>{t('capabilities.card.removeBtn')}</span></Button>
    </div>
  );
}

export function AbstractCapabilityCard({
  item, importingKey, syncingSkillId, onInspect, onEdit, onDelete, onImportDiscoveredSkill, onSyncSkillUpdate,
}: CapabilityCardActionProps) {
  const { t } = useTranslation('settings');
  const partnerNames = item.usedByPartnerNames.join(', ');
  const hasUsage = item.usedByPartnerIds.length > 0;
  const usageLabel = hasUsage
    ? t('capabilities.card.usedByPartners', { count: item.usedByPartnerIds.length })
    : t('capabilities.card.unassignedPartners');
  const hasUpdate = item.updateStatus === 'update-available';

  return (
    <article className={`mbot-cap-card${hasUpdate ? ' mbot-cap-card--update-available' : ''}`} data-testid={`capability-card-${item.kind}-${item.id}`}>
      <div className="mbot-cap-card__head">
        <div className="mbot-cap-card__title-wrap">
          <span className={`mbot-cap-card__icon mbot-cap-card__icon--${item.kind}`}><KindIcon kind={item.kind} /></span>
          <div className="mbot-cap-card__title-meta">
            <div className="mbot-cap-card__name" title={item.name}>{item.name}</div>
            <div className="mbot-cap-card__meta" title={item.endpointOrPath || item.id}>{formatCardSubtitle(item)}</div>
          </div>
        </div>
        <CapabilityCardBadges item={item} />
      </div>
      <div className="mbot-cap-card__desc" title={item.summary || undefined}>{item.summary || t('capabilities.card.noDesc')}</div>
      <div className="mbot-cap-card__foot">
        <span className={`mbot-cap-usage${hasUsage ? ' mbot-cap-usage--active' : ''}`} title={partnerNames || t('capabilities.card.partnerHint')}>
          <Users size={11} aria-hidden="true" />
          <span>{usageLabel}</span>
        </span>
        <CapabilityCardActions item={item} importingKey={importingKey} syncingSkillId={syncingSkillId} onInspect={onInspect} onEdit={onEdit} onDelete={onDelete} onImportDiscoveredSkill={onImportDiscoveredSkill} onSyncSkillUpdate={onSyncSkillUpdate} />
      </div>
    </article>
  );
}

export function SkillSourceSubfilterBar({
  sourceFilter,
  counts,
  onSelect,
}: {
  readonly sourceFilter: SkillSourceFilter;
  readonly counts: Record<SkillSourceFilter, number>;
  readonly onSelect: (next: SkillSourceFilter) => void;
}) {
  const { t } = useTranslation('settings');
  const filters: readonly { id: SkillSourceFilter; label: string }[] = [
    { id: 'all', label: t('capabilities.sourceFilters.all') },
    { id: 'mbot', label: t('capabilities.sourceFilters.mbot') },
    { id: 'bot-pool', label: t('capabilities.sourceFilters.botPool') },
    { id: 'gemini-native', label: t('capabilities.sourceFilters.geminiNative') },
    { id: 'workspace', label: t('capabilities.sourceFilters.workspace') },
    { id: 'partner', label: t('capabilities.sourceFilters.partner') },
  ];
  const available = filters.filter((opt) => opt.id === 'all' || counts[opt.id] > 0);
  if (available.length <= 2) return null;
  return (
    <div className="mbot-cap-subfilters" role="group" aria-label={t('capabilities.sourceFilters.ariaLabel')}>
      <span className="mbot-cap-subfilter-label">{t('capabilities.sourceFilters.label')}</span>
      {available.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className={`mbot-cap-pill${sourceFilter === opt.id ? ' mbot-cap-pill--active' : ''}`}
          aria-pressed={sourceFilter === opt.id}
          onClick={() => onSelect(opt.id)}
        >
          <span>{opt.label}</span>
          <span className="mbot-cap-pill__count">{counts[opt.id]}</span>
        </button>
      ))}
    </div>
  );
}

export interface CapabilitiesGridBodyProps {
  readonly items: readonly AbstractCapabilityItem[];
  readonly grouped: boolean;
  readonly importingKey: string | null;
  readonly syncingSkillId: string | null;
  readonly onInspect: (item: AbstractCapabilityItem) => void;
  readonly onEdit: (item: AbstractCapabilityItem) => void;
  readonly onDelete: (item: AbstractCapabilityItem) => void;
  readonly onImportDiscovered: (item: AbstractCapabilityItem) => void;
  readonly onSyncSkillUpdate: (item: AbstractCapabilityItem) => void;
}

function CapabilityCardList(props: Omit<CapabilitiesGridBodyProps, 'grouped'>) {
  return (
    <div className="mbot-cap-grid">
      {props.items.map((item) => (
        <AbstractCapabilityCard
          key={item.key}
          item={item}
          importingKey={props.importingKey}
          syncingSkillId={props.syncingSkillId}
          onInspect={props.onInspect}
          onEdit={props.onEdit}
          onDelete={props.onDelete}
          onImportDiscoveredSkill={props.onImportDiscovered}
          onSyncSkillUpdate={props.onSyncSkillUpdate}
        />
      ))}
    </div>
  );
}

export function CapabilitiesGridBody({ grouped, ...cardProps }: CapabilitiesGridBodyProps) {
  const { t } = useTranslation('settings');
  if (cardProps.items.length === 0) {
    return <div className="mbot-cap-empty">{t('capabilities.feedback.emptyList')}</div>;
  }
  if (!grouped) return <CapabilityCardList {...cardProps} />;
  const groups: readonly { kind: CapabilityKind; title: string; hint: string }[] = [
    { kind: 'skill', title: t('capabilities.groups.skillTitle'), hint: t('capabilities.groups.skillHint') },
    { kind: 'mcp', title: t('capabilities.groups.mcpTitle'), hint: t('capabilities.groups.mcpHint') },
    { kind: 'runtime', title: t('capabilities.groups.runtimeTitle'), hint: t('capabilities.groups.runtimeHint') },
  ];
  return (
    <div className="mbot-cap-groups">
      {groups.map((sec) => {
        const subset = cardProps.items.filter((item) => item.kind === sec.kind);
        if (subset.length === 0) return null;
        return (
          <section key={sec.kind} className="mbot-cap-group" aria-label={sec.title}>
            <div className="mbot-cap-group__head">
              <div className="mbot-cap-group__title-wrap">
                <KindIcon kind={sec.kind} size={13} />
                <h3 className="mbot-cap-group__title">{sec.title}</h3>
                <Badge tone="neutral" size="xs" mono>{subset.length}</Badge>
              </div>
              <span className="mbot-cap-group__hint">{sec.hint}</span>
            </div>
            <CapabilityCardList {...cardProps} items={subset} />
          </section>
        );
      })}
    </div>
  );
}
