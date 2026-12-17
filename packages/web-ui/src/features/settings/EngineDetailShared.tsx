/**
 * Purpose: Shared detail-pane primitives (CLI binary path editor and 5h/weekly quota progress sections) for Model Providers.
 * Context: Reused by AntigravityDetailPane and CustomProviderDetailPane to keep each pane module concise.
 * Exports/Usage: Export BinaryPathEditorRow, QuotaProgressSection, and AUTH_SOURCE_LABELS.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./QuotaBar.tsx.
 */
import { useEffect, useState } from 'react';
import { FolderCode, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import type { EngineQuotaBucket, EngineRuntimeStatus } from '../../types/index.ts';
import {
  QuotaBar,
  QuotaStaleBanner,
  classifyQuotaWindow,
  formatQuotaRemainingLabel,
  formatQuotaResetTimeLabel,
  formatQuotaUpdatedAt,
  formatQuotaWindowTag,
  normalizeQuotaPercent,
  partitionQuotaGroupsByPool,
  resolveQuotaNotice,
} from './QuotaBar.tsx';

export const AUTH_SOURCE_LABELS: Record<EngineRuntimeStatus['authSource'], string> = {
  get default() { return i18n.t('providers:engineShared.authSources.default'); },
  get 'imported-token'() { return i18n.t('providers:engineShared.authSources.importedToken'); },
  get 'env-override'() { return i18n.t('providers:engineShared.authSources.envOverride'); },
  get unauthenticated() { return i18n.t('providers:engineShared.authSources.unauthenticated'); },
};

function QuotaBucketRow({ bucket }: { readonly bucket: EngineQuotaBucket }) {
  const { t } = useTranslation('providers');
  const remainingPct = normalizeQuotaPercent(bucket.remainingPercent);
  const remainingLabel = formatQuotaRemainingLabel(remainingPct);
  const usedPct = remainingPct === null ? null : 100 - remainingPct;
  const windowKind = classifyQuotaWindow(bucket.window);
  const resetLabel = formatQuotaResetTimeLabel(bucket.resetTime);
  return (
    <div className="mbot-eng-quota-row">
      <div className="mbot-eng-quota-row__top">
        <span className="mbot-eng-quota-row__label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{bucket.label}</span>
          <Badge tone={windowKind === '5h' ? 'info' : 'neutral'} size="xs">{formatQuotaWindowTag(bucket.window)}</Badge>
        </span>
        <span className="mbot-eng-quota-row__meta">{`${remainingLabel} · ${resetLabel}`}</span>
      </div>
      <QuotaBar
        usedPercent={usedPct}
        showRemaining
        ariaLabel={t('engineShared.quotaAria', { label: bucket.label, window: bucket.window })}
        ariaValueText={remainingLabel}
      />
    </div>
  );
}

function QuotaGroupsBody({ groups, emptyCopy }: { readonly groups: EngineRuntimeStatus['quotaGroups']; readonly emptyCopy: string }) {
  if (groups.length === 0) return <div className="mbot-eng-quota-empty">{emptyCopy}</div>;
  const poolSections = partitionQuotaGroupsByPool(groups);
  const showPoolHeaders = poolSections.length > 1 || poolSections.some((s) => s.pool === 'gemini' || s.pool === '3p');
  return (
    <div className="mbot-eng-quota-pools">
      {poolSections.map((sec) => (
        <div key={sec.pool} className="mbot-eng-quota-pool" data-pool={sec.pool}>
          {showPoolHeaders ? <div className="mbot-eng-quota-pool__title">{sec.title}</div> : null}
          <div className="mbot-eng-quota-groups">
            {sec.groups.map((grp) => (
              <div key={grp.groupName} className="mbot-eng-quota-group">
                <div className="mbot-eng-quota-group__title">{grp.groupName}</div>
                {grp.buckets.map((b) => <QuotaBucketRow key={b.id} bucket={b} />)}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function QuotaProgressSection({
  status,
}: {
  readonly status: EngineRuntimeStatus;
  readonly refreshing?: boolean;
  readonly onRefreshQuota?: () => void;
}) {
  const { t } = useTranslation('providers');
  const notice = resolveQuotaNotice(status);
  const updatedAtLabel = formatQuotaUpdatedAt(status.quotaUpdatedAt);
  const emptyCopy =
    status.engine === 'agy'
      ? t('engineShared.emptyAgyQuota')
      : t('engineShared.emptyOtherQuota');

  return (
    <div className="mbot-eng-quota-section">
      <div className="mbot-eng-quota-section__head">
        <div className="mbot-eng-quota-section__title">
          <span>{t('engineShared.quotaTelemetry')}</span>
          {notice?.isStale ? <Badge tone="warn" size="xs">{t('engineShared.cachedBadge')}</Badge> : null}
          {!notice && updatedAtLabel ? <span className="mbot-eng-quota-section__time">{t('engineShared.updatedAt', { time: updatedAtLabel })}</span> : null}
        </div>
      </div>
      {notice ? <QuotaStaleBanner notice={notice} /> : null}
      <QuotaGroupsBody groups={status.quotaGroups} emptyCopy={emptyCopy} />
    </div>
  );
}

export function BinaryPathEditorRow({
  status,
  saving,
  label,
  onSavePath,
}: {
  readonly status: EngineRuntimeStatus;
  readonly saving: boolean;
  readonly label?: string;
  readonly onSavePath: (customPath: string | null) => void;
}) {
  const { t } = useTranslation('providers');
  const [pathInput, setPathInput] = useState(status.customPath ?? status.binaryPath ?? '');
  useEffect(() => {
    setPathInput(status.customPath ?? status.binaryPath ?? '');
  }, [status.customPath, status.binaryPath]);

  const currentEffective = status.customPath ?? status.binaryPath ?? '';
  const resolvedLabel = label ?? t('engineShared.binaryPathLabel');
  return (
    <div className="mbot-eng-bin">
      <div className="mbot-eng-bin__top">
        <span className="mbot-eng-bin__label">{resolvedLabel}</span>
        {status.isCustomPath ? <Badge tone="info" size="xs">{t('engineShared.customPathActive')}</Badge> : <Badge tone="neutral" size="xs">{t('engineShared.pathAutoDetect')}</Badge>}
      </div>
      <div className="mbot-eng-bin__controls">
        <Input
          size="sm"
          value={pathInput}
          leading={<FolderCode size={13} style={{ color: 'var(--text-tertiary)' }} />}
          onChange={(e) => setPathInput(e.target.value)}
          placeholder={status.engine === 'agy' ? t('engineShared.binaryPlaceholderAgy') : t('engineShared.binaryPlaceholderClaude')}
          aria-label={t('engineShared.binaryAria', { engine: status.engine })}
        />
        <Button type="button" variant="secondary" size="sm" loading={saving} disabled={pathInput.trim() === currentEffective} onClick={() => onSavePath(pathInput.trim() || null)}>
          {t('engineShared.saveAndRecheck')}
        </Button>
        {status.isCustomPath ? (
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => onSavePath(null)}>
            <RotateCcw size={12} /><span>{t('engineShared.restoreAutoDetect')}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
