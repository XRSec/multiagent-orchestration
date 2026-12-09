/**
 * Purpose: Right detail pane for Antigravity (unconfigured isolation card + one-click local import, configured header/quota, collapsible CLI/token panel, and per-model toggles).
 * Context: Rendered inside EnginesSettingsSection's 2-pane split when 'agy' is selected on the left rail.
 * Exports/Usage: Export AntigravityDetailPane from './AntigravityDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./AntigravityModelsSection.tsx.
 */
import { useMemo, useState } from 'react';
import { ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { EngineRuntimeStatus } from '../../types/index.ts';
import { resolveEffectiveCatalog, sortCatalogModels } from '../model-selector/index.ts';
import { AgyAccountsSection } from './AgyAccountsSection.tsx';
import { AntigravityModelsSection } from './AntigravityModelsSection.tsx';
import { AUTH_SOURCE_LABELS, BinaryPathEditorRow, QuotaProgressSection } from './EngineDetailShared.tsx';
import { ProviderDetailHeaderShell, buildCanonicalProviderMenuItems } from './ProviderDetailHeaderShell.tsx';
import { isAntigravityConfigured } from './providerSplitModel.ts';

type AgyFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

function resolveAgyHeaderSubtitle(status: EngineRuntimeStatus, configured: boolean, accountsCount: number): string {
  const versionTag = status.version ? `v${status.version.replace(/^v/, '')}` : '未检测到版本';
  const accountLabel = accountsCount > 0
    ? `${accountsCount} 个账号${status.email ? `（默认 ${status.email}）` : ''}`
    : configured
      ? (status.email || AUTH_SOURCE_LABELS[status.authSource])
      : '未配置 MBot 凭证';
  const cliSuffix = status.installed ? '' : ' · 未安装 CLI';
  return `${accountLabel} · ${versionTag}${cliSuffix}`;
}

function AntigravityDetailHeader({
  status,
  configured,
  accountsCount,
  loading,
  onRefreshQuota,
  onToggleCliPath,
  onResetAuth,
}: {
  readonly status: EngineRuntimeStatus;
  readonly configured: boolean;
  readonly accountsCount: number;
  readonly loading: boolean;
  readonly onRefreshQuota: () => void;
  readonly onToggleCliPath: () => void;
  readonly onResetAuth: () => void;
}) {
  const overflowItems = buildCanonicalProviderMenuItems({
    onEditSettings: onToggleCliPath,
    ...(status.loggedIn ? { onDelete: onResetAuth } : {}),
  });
  return (
    <ProviderDetailHeaderShell
      avatar="A"
      name="Antigravity"
      accessBadge="OAuth 多账号池"
      extraBadges={status.subscriptionTier ? [{ label: status.subscriptionTier, tone: 'neutral' }] : undefined}
      subtitle={resolveAgyHeaderSubtitle(status, configured, accountsCount)}
      statusBadge={configured ? { label: '已连接', tone: 'connected' } : { label: '未连接', tone: 'disconnected' }}
      primaryAction={{ label: '刷新状态', variant: 'secondary', loading, onClick: onRefreshQuota }}
      overflowItems={overflowItems}
      testId="antigravity-detail-header"
    />
  );
}

function AntigravityIsolationNotice() {
  return (
    <div className="mbot-agy-isolation-note">
      <ShieldCheck size={14} style={{ color: 'var(--status-ok)' }} />
      <span>
        MBot 凭证独立保存在 <code>&lt;stateDir&gt;/engines/antigravity/</code>，仅作用于 MBot 对话与路由，绝不修改本机 <code>~/.gemini</code> 登录态。
      </span>
    </div>
  );
}

function AgyCliPathAccordion({
  agyStatus,
  loading,
  open,
  onToggleOpen,
  onSaveCustomPath,
}: {
  readonly agyStatus: EngineRuntimeStatus;
  readonly loading: boolean;
  readonly open: boolean;
  readonly onToggleOpen: (next: boolean) => void;
  readonly onSaveCustomPath: (customPath: string | null) => void;
}) {
  return (
    <details className="mbot-cp-accordion" open={open} onToggle={(e) => onToggleOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>CLI 路径与存储隔离</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <BinaryPathEditorRow status={agyStatus} saving={loading} label="Antigravity CLI 路径" onSavePath={onSaveCustomPath} />
        <AntigravityIsolationNotice />
      </div>
    </details>
  );
}

function useAntigravityPaneController() {
  const [savingModels, setSavingModels] = useState(false);
  const [cliOpen, setCliOpen] = useState(false);
  const [feedback, setFeedback] = useState<AgyFeedback>(null);

  const updateModels = async (input: { modelId?: string; enabled?: boolean; disabledModelIds?: string[] }, lockAll = false): Promise<void> => {
    if (lockAll) setSavingModels(true);
    setFeedback(null);
    try { await daemonStore.updateAntigravityModels(input); }
    catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '更新 Antigravity 模型状态失败。' }); }
    finally { if (lockAll) setSavingModels(false); }
  };

  const resetAuth = async (): Promise<void> => {
    setFeedback(null);
    try {
      await daemonStore.resetAntigravityOAuth?.();
      setFeedback({ tone: 'ok', text: '已重置 Antigravity MBot OAuth 凭证。' });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '重置 Antigravity OAuth 凭证失败。' });
    }
  };

  return { savingModels, cliOpen, setCliOpen, feedback, updateModels, resetAuth };
}

export function AntigravityDetailPane({
  agyStatus,
  loading,
  onRefreshQuota,
  onSaveCustomPath,
}: {
  readonly agyStatus: EngineRuntimeStatus;
  readonly loading: boolean;
  readonly onRefreshQuota: () => void;
  readonly onSaveCustomPath: (customPath: string | null) => void;
}) {
  const catalog = useDaemonStore((s) => s.modelsCatalog);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const ctrl = useAntigravityPaneController();
  const configured = isAntigravityConfigured(agyStatus) || agyAccounts.length > 0;
  const agyModels = useMemo(() => sortCatalogModels(resolveEffectiveCatalog(catalog, { includeDisabled: true }), 'agy'), [catalog]);

  return (
    <div className="mbot-pd-pane" aria-label="Antigravity 详情">
      <AntigravityDetailHeader
        status={agyStatus} configured={configured} accountsCount={agyAccounts.length} loading={loading}
        onRefreshQuota={onRefreshQuota} onToggleCliPath={() => ctrl.setCliOpen((v) => !v)} onResetAuth={() => void ctrl.resetAuth()}
      />
      {agyStatus.error ? <div className="mbot-eng-feedback mbot-eng-feedback--danger">{agyStatus.error}</div> : null}
      {ctrl.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${ctrl.feedback.tone}`}>{ctrl.feedback.text}</div> : null}
      <AgyAccountsSection />
      {configured && agyAccounts.length === 0 ? <QuotaProgressSection status={agyStatus} refreshing={loading} onRefreshQuota={onRefreshQuota} /> : null}
      <AgyCliPathAccordion agyStatus={agyStatus} loading={loading} open={ctrl.cliOpen} onToggleOpen={ctrl.setCliOpen} onSaveCustomPath={onSaveCustomPath} />
      <AntigravityModelsSection models={agyModels} saving={ctrl.savingModels} onToggleModel={(modelId, enabled) => void ctrl.updateModels({ modelId, enabled }, false)} onBatchUpdateDisabled={(disabledModelIds) => void ctrl.updateModels({ disabledModelIds }, true)} />
    </div>
  );
}
