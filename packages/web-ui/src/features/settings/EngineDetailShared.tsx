/**
 * Purpose: Shared detail-pane primitives (CLI binary path editor and 5h/weekly quota progress sections) for Model Providers.
 * Context: Reused by AntigravityDetailPane and CustomProviderDetailPane to keep each pane module concise.
 * Exports/Usage: Export BinaryPathEditorRow, QuotaProgressSection, and AUTH_SOURCE_LABELS.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./QuotaBar.tsx.
 */
import { useEffect, useState } from 'react';
import { FolderCode, RotateCcw } from 'lucide-react';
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
  default: '系统默认凭证',
  'imported-token': '已导入 OAuth 凭证',
  'env-override': '自定义端点覆盖',
  unauthenticated: '未登录',
};

function QuotaBucketRow({ bucket }: { readonly bucket: EngineQuotaBucket }) {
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
        ariaLabel={`${bucket.label} ${bucket.window} 配额`}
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
  const notice = resolveQuotaNotice(status);
  const updatedAtLabel = formatQuotaUpdatedAt(status.quotaUpdatedAt);
  const emptyCopy =
    status.engine === 'agy'
      ? '暂无实时配额遥测数据（登录后点击顶部「刷新额度 / 检测」拉取 5h / 周度配额）。'
      : '当前端点暂未上报实时配额遥测（部分自定义中转端点支持配额展示）。';

  return (
    <div className="mbot-eng-quota-section">
      <div className="mbot-eng-quota-section__head">
        <div className="mbot-eng-quota-section__title">
          <span>配额遥测</span>
          {notice?.isStale ? <Badge tone="warn" size="xs">缓存</Badge> : null}
          {!notice && updatedAtLabel ? <span className="mbot-eng-quota-section__time">{`更新于 ${updatedAtLabel}`}</span> : null}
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
  label = '可执行文件路径',
  onSavePath,
}: {
  readonly status: EngineRuntimeStatus;
  readonly saving: boolean;
  readonly label?: string;
  readonly onSavePath: (customPath: string | null) => void;
}) {
  const [pathInput, setPathInput] = useState(status.customPath ?? status.binaryPath ?? '');
  useEffect(() => {
    setPathInput(status.customPath ?? status.binaryPath ?? '');
  }, [status.customPath, status.binaryPath]);

  const currentEffective = status.customPath ?? status.binaryPath ?? '';
  return (
    <div className="mbot-eng-bin">
      <div className="mbot-eng-bin__top">
        <span className="mbot-eng-bin__label">{label}</span>
        {status.isCustomPath ? <Badge tone="info" size="xs">自定义路径生效中</Badge> : <Badge tone="neutral" size="xs">PATH 自动检测</Badge>}
      </div>
      <div className="mbot-eng-bin__controls">
        <Input
          size="sm"
          value={pathInput}
          leading={<FolderCode size={13} style={{ color: 'var(--text-tertiary)' }} />}
          onChange={(e) => setPathInput(e.target.value)}
          placeholder={status.engine === 'agy' ? '自动检测 agy 二进制路径，或手动填写绝对路径…' : '自动检测 claude 二进制路径，或手动填写绝对路径…'}
          aria-label={`${status.engine} 可执行文件路径`}
        />
        <Button type="button" variant="secondary" size="sm" loading={saving} disabled={pathInput.trim() === currentEffective} onClick={() => onSavePath(pathInput.trim() || null)}>
          保存并重检
        </Button>
        {status.isCustomPath ? (
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => onSavePath(null)}>
            <RotateCcw size={12} /><span>恢复自动检测</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
