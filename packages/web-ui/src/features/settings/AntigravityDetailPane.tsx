/**
 * Purpose: Right detail pane for Antigravity (unconfigured isolation card + one-click local import, configured header/quota, collapsible CLI/token panel, and per-model toggles).
 * Context: Rendered inside EnginesSettingsSection's 2-pane split when 'agy' is selected on the left rail.
 * Exports/Usage: Export AntigravityDetailPane from './AntigravityDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./AntigravityModelsSection.tsx.
 */
import { useMemo, useState } from 'react';
import { Download, KeyRound, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { EngineRuntimeStatus } from '../../types/index.ts';
import { resolveEffectiveCatalog, sortCatalogModels } from '../model-selector/index.ts';
import { AntigravityModelsSection } from './AntigravityModelsSection.tsx';
import { AUTH_SOURCE_LABELS, BinaryPathEditorRow, QuotaProgressSection } from './EngineDetailShared.tsx';
import { isAntigravityConfigured } from './providerSplitModel.ts';
import { AntigravityTokenImportPanel } from './TokenImportPanels.tsx';

type AgyFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

function AntigravityDetailHeader({
  status,
  configured,
}: {
  readonly status: EngineRuntimeStatus;
  readonly configured: boolean;
}) {
  const versionTag = status.version ? `v${status.version.replace(/^v/, '')}` : '未检测到版本';
  const accountLabel = configured ? (status.email || AUTH_SOURCE_LABELS[status.authSource]) : '未配置 MBot 凭证';
  return (
    <div className="mbot-pd-head">
      <div className="mbot-pd-head__identity">
        <span className="mbot-pd-head__avatar mbot-pr-avatar--agy" aria-hidden="true">A</span>
        <div className="mbot-pd-head__titles">
          <div className="mbot-pd-head__name-row">
            <h3 className="mbot-pd-head__title">Antigravity</h3>
            <Badge tone="neutral" size="xs">插件</Badge>
            <Badge tone={configured ? 'ok' : 'warn'} size="xs">{configured ? '已配置' : '未配置'}</Badge>
            {status.subscriptionTier ? <Badge tone="accent" size="xs">{status.subscriptionTier}</Badge> : null}
          </div>
          <div className="mbot-pd-head__sub">
            <span>{accountLabel}</span><span>·</span><span>{versionTag}</span>
            {!status.installed ? <><span>·</span><span style={{ color: 'var(--status-danger)' }}>未安装 CLI</span></> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function AntigravityIsolationNotice() {
  return (
    <div className="mbot-agy-isolation-note">
      <ShieldCheck size={14} />
      <span>
        MBot 凭证独立保存在 <code>&lt;stateDir&gt;/engines/antigravity/</code>，仅作用于 MBot 对话与路由，绝不修改本机 <code>~/.gemini</code> 登录态。
      </span>
    </div>
  );
}

function UnconfiguredAgyCard({
  importingLocal,
  feedback,
  onImportLocal,
}: {
  readonly importingLocal: boolean;
  readonly feedback: AgyFeedback;
  readonly onImportLocal: () => void;
}) {
  return (
    <section className="mbot-agy-unconfigured-card" aria-label="未配置 MBot 凭证">
      <div className="mbot-agy-unconfigured-card__head">
        <div className="mbot-agy-unconfigured-card__title-wrap">
          <KeyRound size={15} />
          <h4 className="mbot-agy-unconfigured-card__title">未配置 MBot 凭证</h4>
        </div>
        <Button type="button" variant="cta" size="sm" loading={importingLocal} onClick={onImportLocal}>
          {!importingLocal ? <Download size={13} /> : null}
          <span>从本机导入 Antigravity 登录</span>
        </Button>
      </div>
      <AntigravityIsolationNotice />
      {feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${feedback.tone}`}>{feedback.text}</div> : null}
      <AntigravityTokenImportPanel />
    </section>
  );
}

function AgyCliAndAuthAccordion({
  agyStatus,
  configured,
  loading,
  importingLocal,
  onSaveCustomPath,
  onImportLocal,
}: {
  readonly agyStatus: EngineRuntimeStatus;
  readonly configured: boolean;
  readonly loading: boolean;
  readonly importingLocal: boolean;
  readonly onSaveCustomPath: (customPath: string | null) => void;
  readonly onImportLocal: () => void;
}) {
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>{configured ? 'CLI 路径与凭证管理' : 'CLI 路径设置'}</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <BinaryPathEditorRow status={agyStatus} saving={loading} label="Antigravity CLI 路径" onSavePath={onSaveCustomPath} />
        {configured ? (
          <>
            <AntigravityIsolationNotice />
            <div className="mbot-agy-local-reimport">
              <Button type="button" variant="secondary" size="xs" loading={importingLocal} onClick={onImportLocal}>
                {!importingLocal ? <Download size={12} /> : null}
                <span>从本机导入 Antigravity 登录</span>
              </Button>
            </div>
            <AntigravityTokenImportPanel />
          </>
        ) : null}
      </div>
    </details>
  );
}

function useAntigravityPaneController() {
  const [importingLocal, setImportingLocal] = useState(false);
  const [savingModels, setSavingModels] = useState(false);
  const [feedback, setFeedback] = useState<AgyFeedback>(null);

  const importLocal = async (): Promise<void> => {
    setImportingLocal(true);
    setFeedback(null);
    try {
      const res = await daemonStore.importAntigravityLocalAuth();
      setFeedback({ tone: 'ok', text: `已导入本机 Antigravity 登录（${res.email ?? res.maskedToken}）。` });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '导入本机 Antigravity 登录失败。' });
    } finally { setImportingLocal(false); }
  };

  const updateModels = async (input: { modelId?: string; enabled?: boolean; disabledModelIds?: string[] }, lockAll = false): Promise<void> => {
    if (lockAll) setSavingModels(true);
    setFeedback(null);
    try { await daemonStore.updateAntigravityModels(input); }
    catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '更新 Antigravity 模型状态失败。' }); }
    finally { if (lockAll) setSavingModels(false); }
  };

  return { importingLocal, savingModels, feedback, importLocal, updateModels };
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
  const ctrl = useAntigravityPaneController();
  const configured = isAntigravityConfigured(agyStatus);
  const agyModels = useMemo(() => sortCatalogModels(resolveEffectiveCatalog(catalog, { includeDisabled: true }), 'agy'), [catalog]);

  return (
    <div className="mbot-pd-pane" aria-label="Antigravity 详情">
      <AntigravityDetailHeader status={agyStatus} configured={configured} />
      {agyStatus.error ? <div className="mbot-eng-feedback mbot-eng-feedback--danger">{agyStatus.error}</div> : null}
      {!configured ? (
        <UnconfiguredAgyCard importingLocal={ctrl.importingLocal} feedback={ctrl.feedback} onImportLocal={() => void ctrl.importLocal()} />
      ) : (
        <>
          {ctrl.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${ctrl.feedback.tone}`}>{ctrl.feedback.text}</div> : null}
          <QuotaProgressSection status={agyStatus} refreshing={loading} onRefreshQuota={onRefreshQuota} />
        </>
      )}
      <AgyCliAndAuthAccordion agyStatus={agyStatus} configured={configured} loading={loading} importingLocal={ctrl.importingLocal} onSaveCustomPath={onSaveCustomPath} onImportLocal={() => void ctrl.importLocal()} />
      <AntigravityModelsSection models={agyModels} saving={ctrl.savingModels} onToggleModel={(modelId, enabled) => void ctrl.updateModels({ modelId, enabled }, false)} onBatchUpdateDisabled={(disabledModelIds) => void ctrl.updateModels({ disabledModelIds }, true)} />
    </div>
  );
}
