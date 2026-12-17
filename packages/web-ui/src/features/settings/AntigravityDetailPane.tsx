/**
 * Purpose: Right detail pane for Antigravity (unconfigured isolation card + one-click local import, configured header/quota, collapsible CLI/token panel, and per-model toggles).
 * Context: Rendered inside EnginesSettingsSection's 2-pane split when 'agy' is selected on the left rail.
 * Exports/Usage: Export AntigravityDetailPane from './AntigravityDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./AntigravityModelsSection.tsx.
 */
import { useMemo, useState } from 'react';
import { ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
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
  const versionTag = status.version ? `v${status.version.replace(/^v/, '')}` : i18n.t('providers:agy.detail.versionUnknown');
  const defaultSuffix = status.email ? i18n.t('providers:agy.detail.accountsDefaultSuffix', { email: status.email }) : '';
  const accountLabel = accountsCount > 0
    ? i18n.t('providers:agy.detail.accountsSummary', { count: accountsCount, suffix: defaultSuffix })
    : configured
      ? (status.email || AUTH_SOURCE_LABELS[status.authSource])
      : i18n.t('providers:agy.detail.unconfiguredCreds');
  const cliSuffix = status.installed ? '' : i18n.t('providers:agy.detail.cliNotInstalledSuffix');
  return `${accountLabel} · ${versionTag}${cliSuffix}`;
}

function AntigravityDetailHeader({
  status,
  configured,
  accountsCount,
  onToggleCliPath,
  onResetAuth,
}: {
  readonly status: EngineRuntimeStatus;
  readonly configured: boolean;
  readonly accountsCount: number;
  readonly onToggleCliPath: () => void;
  readonly onResetAuth: () => void;
}) {
  const { t } = useTranslation('providers');
  const overflowItems = buildCanonicalProviderMenuItems({
    onEditSettings: onToggleCliPath,
    ...(status.loggedIn ? { onDelete: onResetAuth } : {}),
  });
  return (
    <ProviderDetailHeaderShell
      avatar="A"
      name="Antigravity"
      accessBadge={t('agy.detail.accessBadge')}
      extraBadges={status.subscriptionTier ? [{ label: status.subscriptionTier, tone: 'neutral' }] : undefined}
      subtitle={resolveAgyHeaderSubtitle(status, configured, accountsCount)}
      statusBadge={configured ? { label: t('common.status.connected'), tone: 'connected' } : { label: t('common.status.disconnected'), tone: 'disconnected' }}
      overflowItems={overflowItems}
      testId="antigravity-detail-header"
    />
  );
}

function AntigravityIsolationNotice() {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-isolation-note">
      <ShieldCheck size={14} style={{ color: 'var(--status-ok)' }} />
      <span>
        {t('agy.detail.isolationPrefix')}<code>&lt;stateDir&gt;/engines/antigravity/</code>{t('agy.detail.isolationMiddle')}<code>~/.gemini</code>{t('agy.detail.isolationSuffix')}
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
  const { t } = useTranslation('providers');
  return (
    <details className="mbot-cp-accordion" open={open} onToggle={(e) => onToggleOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>{t('agy.detail.cliPathSection')}</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <BinaryPathEditorRow status={agyStatus} saving={loading} label={t('agy.detail.cliPathLabel')} onSavePath={onSaveCustomPath} />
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
    catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:agy.detail.updateModelsFailed') }); }
    finally { if (lockAll) setSavingModels(false); }
  };

  const resetAuth = async (): Promise<void> => {
    setFeedback(null);
    try {
      await daemonStore.resetAntigravityOAuth?.();
      setFeedback({ tone: 'ok', text: i18n.t('providers:agy.detail.resetOAuthSuccess') });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:agy.detail.resetOAuthFailed') });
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
  const { t } = useTranslation('providers');
  const catalog = useDaemonStore((s) => s.modelsCatalog);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const ctrl = useAntigravityPaneController();
  const configured = isAntigravityConfigured(agyStatus) || agyAccounts.length > 0;
  const agyModels = useMemo(() => sortCatalogModels(resolveEffectiveCatalog(catalog, { includeDisabled: true }), 'agy'), [catalog]);

  return (
    <div className="mbot-pd-pane" aria-label={t('agy.detail.paneAria')}>
      <AntigravityDetailHeader
        status={agyStatus} configured={configured} accountsCount={agyAccounts.length}
        onToggleCliPath={() => ctrl.setCliOpen((v) => !v)} onResetAuth={() => void ctrl.resetAuth()}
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
