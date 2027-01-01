/**
 * Purpose: Per-account card component for the Antigravity multi-account pool (status pill, tier badge, verification link, 5h/weekly QuotaBar rows, and pause/refresh/remove controls).
 * Context: Rendered inside AgyAccountsSection.tsx for each AntigravityAccountSummary entry.
 * Exports/Usage: Export AgyAccountCard from './AgyAccountCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./QuotaBar.tsx.
 */
import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, ExternalLink, LogOut, Pause, Pencil, Play, RefreshCw, ShieldAlert, Star, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input, type BadgeTone } from '../../components/ui/index.ts';
import type { AgyAccountStatus, AntigravityAccountSummary, EngineQuotaBucket } from '../../types/index.ts';
import { AGY_PLAN_META, resolveAccountPlan } from './agyAllocationModel.ts';
import {
  QuotaBar,
  classifyQuotaWindow,
  formatQuotaRemainingLabel,
  formatQuotaResetTimeLabel,
  formatQuotaUpdatedAt,
  formatQuotaWindowTag,
  localizeQuotaBucketLabel,
  normalizeQuotaPercent,
  partitionQuotaGroupsByPool,
  quotaSeverity,
  resolveQuotaGroupPool,
  type QuotaPoolPartition,
  type QuotaWindowKind,
} from './QuotaBar.tsx';

const ACCOUNT_STATUS_TONES: Record<AgyAccountStatus, { readonly key: 'ready' | 'cooldown' | 'verificationRequired' | 'paused' | 'loggedOut'; readonly tone: BadgeTone }> = {
  ready: { key: 'ready', tone: 'ok' },
  cooldown: { key: 'cooldown', tone: 'warn' },
  'verification-required': { key: 'verificationRequired', tone: 'danger' },
  paused: { key: 'paused', tone: 'neutral' },
  'logged-out': { key: 'loggedOut', tone: 'neutral' },
};

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  return Boolean(raw && /^https?:\/\//i.test(raw.trim()));
}

interface GroupedAccountBucket {
  readonly groupName: string;
  readonly bucket: EngineQuotaBucket;
}

function shortQuotaGroupName(groupName: string): string {
  if (/gemini/i.test(groupName)) return 'Gemini';
  if (/claude|gpt/i.test(groupName)) return 'Claude/GPT';
  return groupName;
}

function localizedWindowLabelForKind(kind: QuotaWindowKind): string | null {
  if (kind === '5h') return i18n.t('providers:quotaBar.label5h');
  if (kind === 'weekly') return i18n.t('providers:quotaBar.labelWeekly');
  return null;
}

function formatAccountQuotaRowTitle(
  groupName: string,
  bucket: Pick<EngineQuotaBucket, 'label' | 'window'>,
): { readonly title: string; readonly showBadge: boolean } {
  const shortGroup = shortQuotaGroupName(groupName);
  const localized = localizeQuotaBucketLabel(bucket.label, bucket.window);
  if (localized.windowCovered) return { title: `${shortGroup} · ${localized.text}`, showBadge: false };
  const lowerText = localized.text.toLowerCase();
  if (lowerText === shortGroup.toLowerCase() || lowerText === groupName.trim().toLowerCase()) {
    const winLabel = localizedWindowLabelForKind(classifyQuotaWindow(bucket.window));
    return winLabel ? { title: `${shortGroup} · ${winLabel}`, showBadge: false } : { title: shortGroup, showBadge: true };
  }
  const title = lowerText.startsWith(shortGroup.toLowerCase()) ? localized.text : `${shortGroup} · ${localized.text}`;
  return { title, showBadge: true };
}

function AccountQuotaRow({ groupName, bucket }: GroupedAccountBucket) {
  const { t } = useTranslation('providers');
  const remainingPct = normalizeQuotaPercent(bucket.remainingPercent);
  const remainingLabel = formatQuotaRemainingLabel(remainingPct);
  const resetLabel = formatQuotaResetTimeLabel(bucket.resetTime);
  const usedPct = remainingPct === null ? null : 100 - remainingPct;
  const severity = quotaSeverity(usedPct);
  const kind = classifyQuotaWindow(bucket.window);
  const { title, showBadge } = formatAccountQuotaRowTitle(groupName, bucket);
  return (
    <div className="mbot-agy-card__quota-item">
      <div className="mbot-agy-card__quota-top">
        <span className="mbot-agy-card__quota-label">
          <span className="mbot-agy-card__quota-title">{title}</span>
          {showBadge ? <Badge tone={kind === '5h' ? 'info' : 'neutral'} size="xs">{formatQuotaWindowTag(bucket.window)}</Badge> : null}
        </span>
        <span className="mbot-agy-card__quota-meta">
          <strong className={`mbot-agy-card__quota-pct mbot-agy-card__quota-pct--${severity}`}>{remainingLabel}</strong>
          <span className="mbot-agy-card__quota-reset">{resetLabel}</span>
        </span>
      </div>
      <QuotaBar
        usedPercent={usedPct}
        showRemaining
        ariaLabel={t('engineShared.quotaAria', { label: title, window: bucket.window })}
        ariaValueText={remainingLabel}
      />
    </div>
  );
}

function AccountQuotaPoolSection({ section }: { readonly section: QuotaPoolPartition }) {
  const { t } = useTranslation('providers');
  const buckets = section.groups.flatMap((g) => g.buckets.map((bucket) => ({ groupName: g.groupName, bucket })));
  if (buckets.length === 0) return null;
  const isGeminiPool = resolveQuotaGroupPool({ groupName: section.title, pool: section.pool }) === 'gemini';
  return (
    <div className={`mbot-agy-card__pool-group mbot-agy-card__pool-group--${section.pool}`} data-pool={section.pool}>
      <div className="mbot-agy-card__pool-title">
        <span>{section.title}</span>
        <Badge tone={section.pool === 'gemini' ? 'info' : 'neutral'} size="xs">
          {isGeminiPool ? t('agy.card.primaryPoolBadge') : t('agy.card.thirdPartyPoolBadge')}
        </Badge>
      </div>
      <div className="mbot-agy-card__quotas">
        {buckets.map((entry) => <AccountQuotaRow key={`${entry.groupName}:${entry.bucket.id}`} {...entry} />)}
      </div>
    </div>
  );
}

function AccountVerificationAlert({ url }: { readonly url: string }) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-card__alert mbot-agy-card__alert--danger">
      <ShieldAlert size={13} />
      <span>{t('agy.card.verifyAlertText')}</span>
      <a href={url} target="_blank" rel="noopener noreferrer" className="mbot-agy-card__verify-link">
        <span>{t('agy.card.goVerify')}</span>
        <ExternalLink size={11} />
      </a>
    </div>
  );
}

function AccountWarnAlert({ cooldownLabel, lastError }: { readonly cooldownLabel: string | null; readonly lastError: string | null }) {
  const { t } = useTranslation('providers');
  if (!cooldownLabel && !lastError) return null;
  return (
    <div className="mbot-agy-card__alert mbot-agy-card__alert--warn">
      {cooldownLabel ? <span>{t('agy.card.cooldownUntil', { time: cooldownLabel })}</span> : null}
      {lastError ? <span className="mbot-agy-card__error-text">{lastError}</span> : null}
    </div>
  );
}

function AccountAlertStrip({ account, isLoggedOut }: { readonly account: AntigravityAccountSummary; readonly isLoggedOut: boolean }) {
  const { t } = useTranslation('providers');
  const showVerify = account.verificationRequired && isSafeHttpUrl(account.verificationUrl);
  const cooldownLabel = account.cooldownUntil ? formatQuotaUpdatedAt(account.cooldownUntil) : null;
  const hasWarn = Boolean(cooldownLabel || account.lastError);
  if (!isLoggedOut && !showVerify && !hasWarn) return null;

  return (
    <div className="mbot-agy-card__alerts">
      {isLoggedOut ? (
        <div className="mbot-agy-card__alert mbot-agy-card__alert--neutral" data-testid="agy-logged-out-banner">
          <LogOut size={13} />
          <span>{t('agy.card.loggedOutBanner')}</span>
        </div>
      ) : null}
      {showVerify ? <AccountVerificationAlert url={account.verificationUrl!} /> : null}
      <AccountWarnAlert cooldownLabel={cooldownLabel} lastError={account.lastError} />
    </div>
  );
}

function formatActiveLeasesBadge(
  activeLeases: number,
  concurrencyLimit: number | null,
  t: (k: 'agy.card.activeLeasesWithLimit' | 'agy.card.activeLeases', opts: Record<string, number>) => string,
): string | null {
  if (activeLeases <= 0) return null;
  return concurrencyLimit != null
    ? t('agy.card.activeLeasesWithLimit', { active: activeLeases, limit: concurrencyLimit })
    : t('agy.card.activeLeases', { active: activeLeases });
}

function formatAccountSubText(
  account: AntigravityAccountSummary,
  updatedLabel: string | null,
  t: (k: 'agy.card.quotaUpdated', opts: { time: string }) => string,
): string | null {
  const parts: string[] = [];
  if (account.email && account.label && account.label !== account.email) parts.push(account.label);
  if (updatedLabel) parts.push(t('agy.card.quotaUpdated', { time: updatedLabel }));
  return parts.length > 0 ? parts.join(' · ') : null;
}

function AccountIdentityBlock({
  account,
  primaryName,
  updatedLabel,
}: {
  readonly account: AntigravityAccountSummary;
  readonly primaryName: string;
  readonly updatedLabel: string | null;
}) {
  const { t } = useTranslation('providers');
  const statusMeta = ACCOUNT_STATUS_TONES[account.status] ?? ACCOUNT_STATUS_TONES.ready;
  const leasesLabel = formatActiveLeasesBadge(account.activeLeases, account.concurrencyLimit, t);
  const subText = formatAccountSubText(account, updatedLabel, t);
  const planMeta = AGY_PLAN_META[resolveAccountPlan(account)];
  const rawTier = account.subscriptionTier?.trim();
  const planTitle = rawTier && rawTier.toLowerCase() !== planMeta.label.toLowerCase()
    ? t('agy.card.rawPlanTitle', { tier: rawTier })
    : undefined;

  return (
    <div className="mbot-agy-card__identity">
      <div className="mbot-agy-card__title-row">
        <span className="mbot-agy-card__email">{primaryName}</span>
        <Badge tone={statusMeta.tone} size="xs">{t(`common.status.${statusMeta.key}`)}</Badge>
        <Badge tone={planMeta.tone} size="xs" title={planTitle}>{planMeta.label}</Badge>
        {account.isDefault ? <Badge tone="info" size="xs">{t('agy.card.defaultBadge')}</Badge> : null}
        {leasesLabel ? <Badge tone="neutral" size="xs">{leasesLabel}</Badge> : null}
      </div>
      {subText ? <div className="mbot-agy-card__sub">{subText}</div> : null}
    </div>
  );
}

function AccountCardOrderButtons({
  account, busy, index = 0, total = 0, reorderDisabled = false, onMoveUp, onMoveDown,
}: Pick<AgyAccountCardProps, 'account' | 'busy' | 'index' | 'total' | 'reorderDisabled' | 'onMoveUp' | 'onMoveDown'>) {
  const { t } = useTranslation('providers');
  if (total < 2) return null;
  const disableUp = busy || reorderDisabled || index <= 0;
  const disableDown = busy || reorderDisabled || index >= total - 1;
  const upTitle = reorderDisabled ? t('agy.card.reorderDisabledTitle') : t('agy.card.moveUp');
  const downTitle = reorderDisabled ? t('agy.card.reorderDisabledTitle') : t('agy.card.moveDown');
  return (
    <>
      {onMoveUp ? <Button type="button" variant="ghost" size="xs" iconOnly disabled={disableUp} title={upTitle} aria-label={t('agy.card.moveUp')} onClick={() => onMoveUp(account)}><ArrowUp size={12} /></Button> : null}
      {onMoveDown ? <Button type="button" variant="ghost" size="xs" iconOnly disabled={disableDown} title={downTitle} aria-label={t('agy.card.moveDown')} onClick={() => onMoveDown(account)}><ArrowDown size={12} /></Button> : null}
    </>
  );
}

function AccountSetDefaultButton({
  account, busy, isLoggedOut, onSetDefault,
}: Pick<AgyAccountCardProps, 'account' | 'busy' | 'onSetDefault'> & { readonly isLoggedOut: boolean }) {
  const { t } = useTranslation('providers');
  if (account.isDefault || isLoggedOut || !onSetDefault) return null;
  return (
    <Button type="button" variant="ghost" size="xs" disabled={busy} title={t('agy.card.setDefaultTitle')} onClick={() => onSetDefault(account)}>
      <Star size={12} />
      <span>{t('agy.card.setDefault')}</span>
    </Button>
  );
}

function AccountPauseRefreshButtons({
  account, disableLive, refreshing, onTogglePause, onRefreshUsage,
}: Pick<AgyAccountCardProps, 'account' | 'refreshing' | 'onTogglePause' | 'onRefreshUsage'> & { readonly disableLive: boolean }) {
  const { t } = useTranslation('providers');
  return (
    <>
      <Button type="button" variant="secondary" size="xs" disabled={disableLive} onClick={() => onTogglePause(account)}>
        {account.paused ? <Play size={12} /> : <Pause size={12} />}<span>{account.paused ? t('agy.card.resume') : t('agy.card.pause')}</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" iconOnly loading={refreshing} disabled={disableLive} title={t('agy.card.refreshUsageTitle')} aria-label={t('agy.card.refreshUsageTitle')} onClick={() => onRefreshUsage(account)}>
        {!refreshing ? <RefreshCw size={12} /> : null}
      </Button>
    </>
  );
}

function AccountCardActions(props: AgyAccountCardProps & { readonly isLoggedOut: boolean; readonly onStartEditLabel: () => void }) {
  const { t } = useTranslation('providers');
  const { account, busy, refreshing, isLoggedOut, onStartEditLabel, onTogglePause, onRefreshUsage, onLogout, onDelete } = props;
  const showLogout = !isLoggedOut && Boolean(onLogout);
  return (
    <div className="mbot-agy-card__actions">
      <div className="mbot-agy-card__action-group">
        <AccountCardOrderButtons account={account} busy={busy} index={props.index} total={props.total} reorderDisabled={props.reorderDisabled} onMoveUp={props.onMoveUp} onMoveDown={props.onMoveDown} />
        <AccountSetDefaultButton account={account} busy={busy} isLoggedOut={isLoggedOut} onSetDefault={props.onSetDefault} />
        <Button type="button" variant="ghost" size="xs" disabled={busy} title={t('agy.card.editLabelTitle')} onClick={onStartEditLabel}><Pencil size={12} /><span>{t('agy.card.labelBtn')}</span></Button>
      </div>
      <div className="mbot-agy-card__action-group">
        <AccountPauseRefreshButtons account={account} disableLive={busy || isLoggedOut} refreshing={refreshing} onTogglePause={onTogglePause} onRefreshUsage={onRefreshUsage} />
        {showLogout ? <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => onLogout!(account)}><LogOut size={12} /><span>{t('agy.card.logout')}</span></Button> : null}
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => onDelete(account)}><Trash2 size={12} /><span>{t('common.actions.remove')}</span></Button>
      </div>
    </div>
  );
}


function InlineLabelEditor({
  value,
  busy,
  onChange,
  onSave,
  onCancel,
}: {
  readonly value: string;
  readonly busy: boolean;
  readonly onChange: (next: string) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-card__label-edit">
      <Input
        size="sm"
        value={value}
        placeholder={t('agy.card.labelPlaceholder')}
        aria-label={t('agy.card.labelAria')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onSave(); if (e.key === 'Escape') onCancel(); }}
      />
      <Button type="button" variant="primary" size="xs" disabled={busy || !value.trim()} onClick={onSave}>
        <Check size={12} /><span>{t('common.actions.save')}</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>
        <X size={12} /><span>{t('common.actions.cancel')}</span>
      </Button>
    </div>
  );
}

export interface AgyAccountCardProps {
  readonly account: AntigravityAccountSummary;
  readonly busy: boolean;
  readonly refreshing: boolean;
  readonly index?: number;
  readonly total?: number;
  readonly reorderDisabled?: boolean;
  readonly onMoveUp?: (account: AntigravityAccountSummary) => void;
  readonly onMoveDown?: (account: AntigravityAccountSummary) => void;
  readonly onSetDefault?: (account: AntigravityAccountSummary) => void;
  readonly onRenameLabel?: (account: AntigravityAccountSummary, label: string) => void;
  readonly onTogglePause: (account: AntigravityAccountSummary) => void;
  readonly onRefreshUsage: (account: AntigravityAccountSummary) => void;
  readonly onLogout?: (account: AntigravityAccountSummary) => void;
  readonly onDelete: (account: AntigravityAccountSummary) => void;
}

export function AgyAccountCard(props: AgyAccountCardProps) {
  const { t } = useTranslation('providers');
  const { account } = props;
  const [editingLabel, setEditingLabel] = useState(false);
  const [labelDraft, setLabelDraft] = useState(account.label);
  const isLoggedOut = account.status === 'logged-out' || account.loggedOut === true;
  const primaryName = account.email || account.label || account.id;
  const poolSections = partitionQuotaGroupsByPool(account.quotaGroups).filter((sec) =>
    sec.groups.some((g) => g.buckets.length > 0),
  );
  const updatedLabel = formatQuotaUpdatedAt(account.quotaUpdatedAt);
  const startEdit = () => { setLabelDraft(account.label || account.email || ''); setEditingLabel(true); };
  const saveEdit = () => {
    const trimmed = labelDraft.trim();
    if (trimmed && props.onRenameLabel) props.onRenameLabel(account, trimmed);
    setEditingLabel(false);
  };

  return (
    <article
      className={`mbot-agy-card${account.paused || isLoggedOut ? ' mbot-agy-card--paused' : ''}`}
      aria-label={t('agy.card.cardAria', { name: primaryName })}
    >
      <div className="mbot-agy-card__head">
        <AccountIdentityBlock account={account} primaryName={primaryName} updatedLabel={updatedLabel} />
        <AccountCardActions {...props} isLoggedOut={isLoggedOut} onStartEditLabel={startEdit} />
      </div>
      {editingLabel ? (
        <InlineLabelEditor value={labelDraft} busy={props.busy} onChange={setLabelDraft} onSave={saveEdit} onCancel={() => setEditingLabel(false)} />
      ) : null}
      <AccountAlertStrip account={account} isLoggedOut={isLoggedOut} />
      {poolSections.length > 0 ? (
        <div className="mbot-agy-card__pools">
          {poolSections.map((sec) => <AccountQuotaPoolSection key={sec.pool} section={sec} />)}
        </div>
      ) : (
        <div className="mbot-agy-card__quota-empty">{t('agy.card.emptyQuota')}</div>
      )}
    </article>
  );
}
