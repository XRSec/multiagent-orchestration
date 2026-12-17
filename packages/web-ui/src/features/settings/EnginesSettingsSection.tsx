/**
 * Purpose: Settings -> Model Providers 2-pane Master-Detail hub (left provider rail + right detail/create/import pane).
 * Context: Hydrates /api/engines/status, /api/models/catalog, /api/engines/claude/providers, and local Claude configs on mount.
 * Exports/Usage: Export EnginesSettingsSection from './EnginesSettingsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ProviderRailSidebar, CustomProviderDetailPane, AntigravityDetailPane, ClaudeProviderEditor.
 */
import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Button, showToast } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ClaudeLocalProviderSummary } from '../../types/index.ts';
import { resolveEffectiveCatalog } from '../model-selector/index.ts';
import { AgyApiProviderDetailPane } from './AgyApiProviderDetailPane.tsx';
import { AntigravityDetailPane } from './AntigravityDetailPane.tsx';
import { ClaudeProviderEditor } from './ClaudeProviderEditor.tsx';
import { CustomProviderDetailPane } from './CustomProviderDetailPane.tsx';
import { ProviderRailSidebar } from './ProviderRailSidebar.tsx';
import { SmartRoutesDetailPane } from './SmartRoutesDetailPane.tsx';
import {
  countAgyCatalogModels,
  isAgyApiSelection,
  isClaudeProviderSelection,
  isSmartRoutesSelection,
  reconcileProviderSelection,
  resolveDefaultProviderSelection,
  type ProviderSelection,
} from './providerSplitModel.ts';
import {
  consumeProviderNavSelection,
  subscribeProviderNavTarget,
} from './providerNavTarget.ts';
import './enginesSettings.css';
import './claudeProvider.css';
import './smartRoutes.css';
import './providersOverhaul.css';

function ProvidersPageHeader({ loading, onRefreshAll }: { readonly loading: boolean; readonly onRefreshAll: () => void }) {
  const { t } = useTranslation('providers');
  return (
    <header className="mbot-settings-page-head mbot-settings-page-head--row">
      <div>
        <h2 className="mbot-settings-page-head__title">{t('page.title')}</h2>
        <p className="mbot-settings-page-head__desc">{t('page.subtitle')}</p>
      </div>
      <Button type="button" variant="secondary" size="sm" loading={loading} onClick={onRefreshAll}>
        {!loading ? <RefreshCw size={13} /> : null}
        <span>{t('page.refreshQuotas')}</span>
      </Button>
    </header>
  );
}

interface DetailSwitchProps {
  readonly selection: ProviderSelection;
  readonly activeClaudeProviderId: string | null;
  readonly prefillSnippet: string | null;
  readonly loading: boolean;
  readonly runGuarded: (work: () => Promise<unknown>, fallbackMsg: string) => Promise<void>;
  readonly onSelectExplicit: (next: ProviderSelection) => void;
  readonly onClearSnippet: () => void;
  readonly onFillCreateWithSnippet: (raw: string) => void;
}

function ProviderDetailSwitch(props: DetailSwitchProps) {
  const enginesStatus = useDaemonStore((s) => s.enginesStatus);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const { selection } = props;
  if (isSmartRoutesSelection(selection)) return <SmartRoutesDetailPane />;
  const returnDefault = (): void => { props.onClearSnippet(); props.onSelectExplicit(resolveDefaultProviderSelection(claudeProviders, props.activeClaudeProviderId)); };

  if (selection === 'create') {
    return <ClaudeProviderEditor mode="create" editingProfile={null} isActiveProfile={false} initialSnippet={props.prefillSnippet} onCancel={returnDefault} onSaved={(saved) => { props.onClearSnippet(); props.onSelectExplicit({ providerId: saved.id }); }} onAgySaved={(saved) => { props.onClearSnippet(); props.onSelectExplicit({ kind: 'agy-api', providerId: saved.id }); }} />;
  }
  if (selection === 'import') {
    return <ClaudeProviderEditor mode="import" editingProfile={null} isActiveProfile={false} onCancel={returnDefault} onImported={(imported) => props.onSelectExplicit({ providerId: imported.id })} onFillCreateFromImport={props.onFillCreateWithSnippet} onDirectApplied={(activeId) => { if (activeId) props.onSelectExplicit({ providerId: activeId }); }} />;
  }
  if (isAgyApiSelection(selection)) {
    const agyApiProfile = agyApiProviders.find((p) => p.id === selection.providerId) ?? null;
    if (agyApiProfile) return <AgyApiProviderDetailPane profile={agyApiProfile} onAfterDelete={() => props.onSelectExplicit(resolveDefaultProviderSelection(claudeProviders, props.activeClaudeProviderId))} />;
  }
  const selectedProfile = isClaudeProviderSelection(selection) ? claudeProviders.find((p) => p.id === selection.providerId) ?? null : null;
  if (selectedProfile) {
    return (
      <CustomProviderDetailPane
        profile={selectedProfile} isActive={selectedProfile.id === props.activeClaudeProviderId}
        claudeStatus={enginesStatus.claude} enginesSaving={props.loading}
        onSaveCustomPath={(p) => props.runGuarded(() => daemonStore.saveEngineCustomPaths({ claudeCustomPath: p }), i18n.t('providers:page.saveClaudePathFailed'))}
        onAfterDelete={(deleted) => props.onSelectExplicit(resolveDefaultProviderSelection(claudeProviders.filter((p) => p.id !== deleted.id), props.activeClaudeProviderId === deleted.id ? null : props.activeClaudeProviderId))}
      />
    );
  }
  return <AntigravityDetailPane agyStatus={enginesStatus.agy} loading={props.loading} onRefreshQuota={() => void props.runGuarded(() => daemonStore.refreshEnginesStatus(true), i18n.t('providers:page.refreshAgyQuotaFailed'))} onSaveCustomPath={(p) => void props.runGuarded(() => daemonStore.saveEngineCustomPaths({ agyCustomPath: p }), i18n.t('providers:page.saveAgyPathFailed'))} />;
}

function hydrateAllProvidersInitial(): void {
  void daemonStore.refreshEnginesStatus(false).catch(() => null);
  void daemonStore.refreshModelsCatalog(false).catch(() => null);
  void daemonStore.loadClaudeProviders().catch(() => null);
  void daemonStore.fetchClaudeLocalProviders().catch(() => null);
  void daemonStore.refreshSmartRoutes().catch(() => null);
  void daemonStore.loadAntigravityAccounts?.().catch(() => null);
  void daemonStore.loadAgyApiProviders?.().catch(() => null);
}

function useProvidersSplitController() {
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const [initialNav] = useState<ProviderSelection | null>(() => consumeProviderNavSelection());
  const [selection, setSelection] = useState<ProviderSelection>(
    () => initialNav ?? resolveDefaultProviderSelection(claudeProviders, activeClaudeProviderId),
  );
  const [hasUserSelected, setHasUserSelected] = useState(Boolean(initialNav));
  const [prefillSnippet, setPrefillSnippet] = useState<string | null>(null);
  const [quickImporting, setQuickImporting] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    hydrateAllProvidersInitial();
  }, []);

  useEffect(() => subscribeProviderNavTarget(() => {
    const next = consumeProviderNavSelection();
    if (!next) return;
    setHasUserSelected(true);
    setSelection(next);
  }), []);

  useEffect(() => {
    setSelection((prev) => reconcileProviderSelection(prev, claudeProviders, activeClaudeProviderId, hasUserSelected, agyApiProviders));
  }, [claudeProviders, activeClaudeProviderId, agyApiProviders, hasUserSelected]);

  const selectExplicit = (next: ProviderSelection): void => { setHasUserSelected(true); setSelection(next); };
  const runGuarded = async (work: () => Promise<unknown>, fallbackMsg: string): Promise<void> => {
    setBannerError(null);
    try { await work(); } catch (err) { setBannerError(err instanceof Error ? err.message : fallbackMsg); }
  };
  const quickImportLocal = async (local: ClaudeLocalProviderSummary): Promise<void> => {
    setQuickImporting(true);
    setBannerError(null);
    try {
      await daemonStore.applyClaudeProviderConfig({ providerId: local.id });
      const snap = await daemonStore.loadClaudeProviders();
      const targetId = snap.activeProviderId ?? snap.providers.find((p) => p.id === local.id)?.id ?? null;
      if (targetId) selectExplicit({ providerId: targetId });
    } catch (err) { setBannerError(err instanceof Error ? err.message : i18n.t('providers:page.importLocalFailed')); }
    finally { setQuickImporting(false); }
  };

  return { selection, prefillSnippet, setPrefillSnippet, quickImporting, bannerError, selectExplicit, runGuarded, quickImportLocal };
}

async function refreshAllProvidersAndQuotas(): Promise<void> {
  await Promise.allSettled([
    daemonStore.refreshEnginesStatus(true),
    daemonStore.refreshModelsCatalog(true),
    daemonStore.loadClaudeProviders(),
    daemonStore.fetchClaudeLocalProviders(),
    daemonStore.refreshSmartRoutes(),
    daemonStore.loadAntigravityAccounts?.() ?? Promise.resolve(null),
    daemonStore.loadAgyApiProviders?.() ?? Promise.resolve(null),
  ]);
  if (daemonStore.refreshAllAntigravityAccountsUsage) {
    const summary = await daemonStore.refreshAllAntigravityAccountsUsage(3);
    if (summary.total > 0) {
      const parts = [i18n.t('providers:page.agyQuotaToastSucceeded', { succeeded: summary.succeeded, total: summary.total })];
      if (summary.verificationRequired > 0) parts.push(i18n.t('providers:page.agyQuotaToastVerify', { count: summary.verificationRequired }));
      if (summary.failed > 0) parts.push(i18n.t('providers:page.agyQuotaToastFailed', { count: summary.failed }));
      showToast({
        kind: summary.verificationRequired > 0 || summary.failed > 0 ? 'info' : 'success',
        title: i18n.t('providers:page.agyQuotaToastTitle'),
        detail: parts.join(' · '),
      });
    }
  }
}

export function EnginesSettingsSection() {
  const { t } = useTranslation('providers');
  const enginesStatus = useDaemonStore((s) => s.enginesStatus);
  const loading = useDaemonStore((s) => s.enginesLoading);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const localClaudeProviders = useDaemonStore((s) => s.claudeLocalProviders);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const agyModelCounts = useMemo(
    () => countAgyCatalogModels(resolveEffectiveCatalog(modelsCatalog, { includeDisabled: true })),
    [modelsCatalog],
  );
  const ctrl = useProvidersSplitController();
  const handleRefreshAll = (): void => {
    setRefreshingAll(true);
    void ctrl.runGuarded(refreshAllProvidersAndQuotas, t('page.refreshCheckFailed')).finally(() => setRefreshingAll(false));
  };

  return (
    <div className="mbot-settings-stack">
      <ProvidersPageHeader loading={loading || refreshingAll} onRefreshAll={handleRefreshAll} />
      {ctrl.bannerError ? <div className="mbot-sidebar-error" role="alert">{ctrl.bannerError}</div> : null}
      <div className="mbot-providers-split">
        <ProviderRailSidebar
          providers={claudeProviders} activeProviderId={activeClaudeProviderId} agyApiProviders={agyApiProviders} agyStatus={enginesStatus.agy}
          agyModelCounts={agyModelCounts} agyAccountsCount={agyAccounts.length} localProviders={localClaudeProviders} selection={ctrl.selection}
          smartRoutesCount={smartRoutes.length} quickImporting={ctrl.quickImporting}
          onSelect={(next) => { ctrl.setPrefillSnippet(null); ctrl.selectExplicit(next); }}
          onQuickImportLocal={(item) => void ctrl.quickImportLocal(item)}
        />
        <section className="mbot-providers-detail" aria-label={t('page.detailAria')}>
          <ProviderDetailSwitch
            selection={ctrl.selection} activeClaudeProviderId={activeClaudeProviderId} prefillSnippet={ctrl.prefillSnippet}
            loading={loading} runGuarded={ctrl.runGuarded} onSelectExplicit={ctrl.selectExplicit}
            onClearSnippet={() => ctrl.setPrefillSnippet(null)}
            onFillCreateWithSnippet={(raw) => { ctrl.setPrefillSnippet(raw); ctrl.selectExplicit('create'); }}
          />
        </section>
      </div>
    </div>
  );
}
