/**
 * Purpose: Per-account card component for the Antigravity multi-account pool (status pill, tier badge, verification link, 5h/weekly QuotaBar rows, and pause/refresh/remove controls).
 * Context: Rendered inside AgyAccountsSection.tsx for each AntigravityAccountSummary entry.
 * Exports/Usage: Export AgyAccountCard from './AgyAccountCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./QuotaBar.tsx.
 */
import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, ExternalLink, LogOut, Pause, Pencil, Play, RefreshCw, ShieldAlert, Star, Trash2, X } from 'lucide-react';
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
  normalizeQuotaPercent,
  partitionQuotaGroupsByPool,
  resolveQuotaGroupPool,
  type QuotaPoolPartition,
} from './QuotaBar.tsx';

const ACCOUNT_STATUS_META: Record<AgyAccountStatus, { readonly label: string; readonly tone: BadgeTone }> = {
  ready: { label: '就绪', tone: 'ok' },
  cooldown: { label: '冷却中', tone: 'warn' },
  'verification-required': { label: '需验证', tone: 'danger' },
  paused: { label: '已暂停', tone: 'neutral' },
  'logged-out': { label: '已登出', tone: 'neutral' },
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

function AccountQuotaRow({ groupName, bucket }: GroupedAccountBucket) {
  const remainingPct = normalizeQuotaPercent(bucket.remainingPercent);
  const remainingLabel = formatQuotaRemainingLabel(remainingPct);
  const kind = classifyQuotaWindow(bucket.window);
  return (
    <div className="mbot-agy-card__quota-item">
      <div className="mbot-agy-card__quota-top">
        <span className="mbot-agy-card__quota-label">
          <span>{`${shortQuotaGroupName(groupName)} · ${bucket.label}`}</span>
          <Badge tone={kind === '5h' ? 'info' : 'neutral'} size="xs">{formatQuotaWindowTag(bucket.window)}</Badge>
        </span>
        <span className="mbot-agy-card__quota-meta">{`${remainingLabel} · ${formatQuotaResetTimeLabel(bucket.resetTime)}`}</span>
      </div>
      <QuotaBar
        usedPercent={remainingPct === null ? null : 100 - remainingPct}
        showRemaining
        ariaLabel={`${bucket.label} ${bucket.window} 配额`}
        ariaValueText={remainingLabel}
      />
    </div>
  );
}

function AccountQuotaPoolSection({ section }: { readonly section: QuotaPoolPartition }) {
  const buckets = section.groups.flatMap((g) => g.buckets.map((bucket) => ({ groupName: g.groupName, bucket })));
  if (buckets.length === 0) return null;
  return (
    <div className={`mbot-agy-card__pool-group mbot-agy-card__pool-group--${section.pool}`} data-pool={section.pool}>
      <div className="mbot-agy-card__pool-title">
        <span>{section.title}</span>
        <Badge tone={section.pool === 'gemini' ? 'info' : 'neutral'} size="xs">
          {resolveQuotaGroupPool({ groupName: section.title, pool: section.pool }) === 'gemini' ? '主池' : '3P'}
        </Badge>
      </div>
      <div className="mbot-agy-card__quotas">
        {buckets.map((entry) => <AccountQuotaRow key={`${entry.groupName}:${entry.bucket.id}`} {...entry} />)}
      </div>
    </div>
  );
}

function AccountVerificationAlert({ url }: { readonly url: string }) {
  return (
    <div className="mbot-agy-card__alert mbot-agy-card__alert--danger">
      <ShieldAlert size={13} />
      <span>账号需要完成安全验证后才能继续调用</span>
      <a href={url} target="_blank" rel="noopener noreferrer" className="mbot-agy-card__verify-link">
        <span>前往验证</span>
        <ExternalLink size={11} />
      </a>
    </div>
  );
}

function AccountWarnAlert({ cooldownLabel, lastError }: { readonly cooldownLabel: string | null; readonly lastError: string | null }) {
  if (!cooldownLabel && !lastError) return null;
  return (
    <div className="mbot-agy-card__alert mbot-agy-card__alert--warn">
      {cooldownLabel ? <span>{`冷却至 ${cooldownLabel}`}</span> : null}
      {lastError ? <span className="mbot-agy-card__error-text">{lastError}</span> : null}
    </div>
  );
}

function AccountAlertStrip({ account, isLoggedOut }: { readonly account: AntigravityAccountSummary; readonly isLoggedOut: boolean }) {
  const showVerify = account.verificationRequired && isSafeHttpUrl(account.verificationUrl);
  const cooldownLabel = account.cooldownUntil ? formatQuotaUpdatedAt(account.cooldownUntil) : null;
  const hasWarn = Boolean(cooldownLabel || account.lastError);
  if (!isLoggedOut && !showVerify && !hasWarn) return null;

  return (
    <div className="mbot-agy-card__alerts">
      {isLoggedOut ? (
        <div className="mbot-agy-card__alert mbot-agy-card__alert--neutral" data-testid="agy-logged-out-banner">
          <LogOut size={13} />
          <span>账号已安全登出，需重新登录后才可恢复调度</span>
        </div>
      ) : null}
      {showVerify ? <AccountVerificationAlert url={account.verificationUrl!} /> : null}
      <AccountWarnAlert cooldownLabel={cooldownLabel} lastError={account.lastError} />
    </div>
  );
}

function formatActiveLeasesBadge(activeLeases: number, concurrencyLimit: number | null): string | null {
  if (activeLeases <= 0) return null;
  return concurrencyLimit != null ? `并发 ${activeLeases}/${concurrencyLimit}` : `并发 ${activeLeases}`;
}

function formatAccountSubText(account: AntigravityAccountSummary, updatedLabel: string | null): string | null {
  const parts: string[] = [];
  if (account.email && account.label && account.label !== account.email) parts.push(account.label);
  if (updatedLabel) parts.push(`额度更新 ${updatedLabel}`);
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
  const statusMeta = ACCOUNT_STATUS_META[account.status] ?? ACCOUNT_STATUS_META.ready;
  const leasesLabel = formatActiveLeasesBadge(account.activeLeases, account.concurrencyLimit);
  const subText = formatAccountSubText(account, updatedLabel);
  const planMeta = AGY_PLAN_META[resolveAccountPlan(account)];
  const rawTier = account.subscriptionTier?.trim();
  const planTitle = rawTier && rawTier.toLowerCase() !== planMeta.label.toLowerCase()
    ? `原始套餐: ${rawTier}`
    : undefined;

  return (
    <div className="mbot-agy-card__identity">
      <div className="mbot-agy-card__title-row">
        <span className="mbot-agy-card__email">{primaryName}</span>
        <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
        <Badge tone={planMeta.tone} size="xs" title={planTitle}>{planMeta.label}</Badge>
        {account.isDefault ? <Badge tone="info" size="xs">默认</Badge> : null}
        {leasesLabel ? <Badge tone="neutral" size="xs">{leasesLabel}</Badge> : null}
      </div>
      {subText ? <div className="mbot-agy-card__sub">{subText}</div> : null}
    </div>
  );
}

function AccountCardOrderButtons({
  account, busy, index = 0, total = 0, onMoveUp, onMoveDown,
}: Pick<AgyAccountCardProps, 'account' | 'busy' | 'index' | 'total' | 'onMoveUp' | 'onMoveDown'>) {
  if (total < 2) return null;
  const disableUp = busy || index <= 0;
  const disableDown = busy || index >= total - 1;
  return (
    <>
      {onMoveUp ? <Button type="button" variant="ghost" size="xs" iconOnly disabled={disableUp} title="上移优先级" aria-label="上移优先级" onClick={() => onMoveUp(account)}><ArrowUp size={12} /></Button> : null}
      {onMoveDown ? <Button type="button" variant="ghost" size="xs" iconOnly disabled={disableDown} title="下移优先级" aria-label="下移优先级" onClick={() => onMoveDown(account)}><ArrowDown size={12} /></Button> : null}
    </>
  );
}

function AccountSetDefaultButton({
  account, busy, isLoggedOut, onSetDefault,
}: Pick<AgyAccountCardProps, 'account' | 'busy' | 'onSetDefault'> & { readonly isLoggedOut: boolean }) {
  if (account.isDefault || isLoggedOut || !onSetDefault) return null;
  return (
    <Button type="button" variant="ghost" size="xs" disabled={busy} title="设为默认账号" onClick={() => onSetDefault(account)}>
      <Star size={12} />
      <span>设为默认</span>
    </Button>
  );
}

function AccountPauseRefreshButtons({
  account, disableLive, refreshing, onTogglePause, onRefreshUsage,
}: Pick<AgyAccountCardProps, 'account' | 'refreshing' | 'onTogglePause' | 'onRefreshUsage'> & { readonly disableLive: boolean }) {
  return (
    <>
      <Button type="button" variant="secondary" size="xs" disabled={disableLive} onClick={() => onTogglePause(account)}>
        {account.paused ? <Play size={12} /> : <Pause size={12} />}<span>{account.paused ? '恢复' : '暂停'}</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" iconOnly loading={refreshing} disabled={disableLive} title="刷新该账号额度" aria-label="刷新该账号额度" onClick={() => onRefreshUsage(account)}>
        {!refreshing ? <RefreshCw size={12} /> : null}
      </Button>
    </>
  );
}

function AccountCardActions(props: AgyAccountCardProps & { readonly isLoggedOut: boolean; readonly onStartEditLabel: () => void }) {
  const { account, busy, refreshing, isLoggedOut, onStartEditLabel, onTogglePause, onRefreshUsage, onLogout, onDelete } = props;
  const showLogout = !isLoggedOut && Boolean(onLogout);
  return (
    <div className="mbot-agy-card__actions">
      <AccountCardOrderButtons account={account} busy={busy} index={props.index} total={props.total} onMoveUp={props.onMoveUp} onMoveDown={props.onMoveDown} />
      <AccountSetDefaultButton account={account} busy={busy} isLoggedOut={isLoggedOut} onSetDefault={props.onSetDefault} />
      <Button type="button" variant="ghost" size="xs" disabled={busy} title="修改备注" onClick={onStartEditLabel}><Pencil size={12} /><span>备注</span></Button>
      <AccountPauseRefreshButtons account={account} disableLive={busy || isLoggedOut} refreshing={refreshing} onTogglePause={onTogglePause} onRefreshUsage={onRefreshUsage} />
      {showLogout ? <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => onLogout!(account)}><LogOut size={12} /><span>登出</span></Button> : null}
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => onDelete(account)}><Trash2 size={12} /><span>移除</span></Button>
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
  return (
    <div className="mbot-agy-card__label-edit">
      <Input
        size="sm"
        value={value}
        placeholder="输入账号备注"
        aria-label="账号备注"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onSave(); if (e.key === 'Escape') onCancel(); }}
      />
      <Button type="button" variant="primary" size="xs" disabled={busy || !value.trim()} onClick={onSave}>
        <Check size={12} /><span>保存</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>
        <X size={12} /><span>取消</span>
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
      aria-label={`Antigravity 账号 ${primaryName}`}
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
        <div className="mbot-agy-card__quota-empty">暂无配额数据，点击顶部「刷新额度 / 检测」或卡片刷新图标拉取 5h / 周度配额。</div>
      )}
    </article>
  );
}
