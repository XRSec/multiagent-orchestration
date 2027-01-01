/**
 * Purpose: Antigravity multi-account pool management panel (browser OAuth login/cancel, local ~/.gemini import, multi-token/JSON-array paste importer, strategy selector, and per-account cards).
 * Context: Mounted inside AntigravityDetailPane.tsx and hydrated by EnginesSettingsSection.tsx.
 * Exports/Usage: Export AgyAccountsSection from './AgyAccountsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./tokenAutocomplete.ts, ./AgyAccountCard.tsx.
 */
import { useMemo, useState } from 'react';
import { Download, Globe, KeyRound, Layers, Terminal, Upload, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  AgyPoolStrategy,
  AntigravityAccountSummary,
  ImportAgyBatchResult,
  UpdateAgyAllocationsInput,
} from '../../types/index.ts';
import { AgyAccountCard } from './AgyAccountCard.tsx';
import { AgyAccountFilteredEmpty, AgyAccountListControls, useAgyAccountListFilter } from './AgyAccountListControls.tsx';
import { AgyHeadlessLoginBox } from './AgyHeadlessLoginBox.tsx';
import { AgyModelAllocationMatrix } from './AgyModelAllocationMatrix.tsx';
import {
  parseAntigravityBatchImportTokens,
  type AntigravityBatchImportPreviewItem,
  type AntigravityBatchTokenParseResult,
} from './tokenAutocomplete.ts';
import './agyAccounts.css';

type PoolFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

const STRATEGY_OPTIONS: ReadonlyArray<{ readonly value: AgyPoolStrategy; readonly label: string }> = [
  { value: 'model-weighted', get label() { return i18n.t('providers:agy.strategies.modelWeighted'); } },
  { value: 'least-busy', get label() { return i18n.t('providers:agy.strategies.leastBusy'); } },
  { value: 'round-robin', get label() { return i18n.t('providers:agy.strategies.roundRobin'); } },
  { value: 'order', get label() { return i18n.t('providers:agy.strategies.order'); } },
];

function formatBatchImportSummary(prefix: string, res: ImportAgyBatchResult): string {
  const parts = [
    i18n.t('providers:agy.pool.batch.createdCount', { count: res.createdCount }),
    i18n.t('providers:agy.pool.batch.updatedCount', { count: res.updatedCount }),
  ];
  if (res.failedCount > 0) parts.push(i18n.t('providers:agy.pool.batch.failedCount', { count: res.failedCount }));
  return i18n.t('providers:agy.pool.batch.summaryFormat', { prefix, imported: res.importedCount, parts: parts.join(' / ') });
}

function BatchPreviewRow({ item }: { readonly item: AntigravityBatchImportPreviewItem }) {
  const { t } = useTranslation('providers');
  return (
    <li className="mbot-agy-batch-preview__item">
      <Badge tone={item.ok ? 'ok' : 'danger'} size="xs">{item.ok ? t('agy.pool.batch.validBadge') : t('agy.pool.batch.invalidBadge')}</Badge>
      {item.email ? <span className="mbot-agy-batch-preview__email">{item.email}</span> : null}
      {item.maskedToken ? <code className="mbot-eng-preview__mono">{item.maskedToken}</code> : null}
      {item.error ? <span className="mbot-agy-batch-preview__err">{item.error}</span> : null}
    </li>
  );
}

function BatchPreviewList({ preview }: { readonly preview: AntigravityBatchTokenParseResult | null }) {
  const { t } = useTranslation('providers');
  if (!preview || preview.items.length === 0) return null;
  const toneClass = preview.validCount > 0 ? 'mbot-agy-batch-preview--ok' : 'mbot-agy-batch-preview--err';
  return (
    <div className={`mbot-agy-batch-preview ${toneClass}`}>
      <div className="mbot-agy-batch-preview__summary">
        <span>{t('agy.pool.batch.previewSummary', { total: preview.items.length, valid: preview.validCount })}</span>
      </div>
      <ul className="mbot-agy-batch-preview__list">
        {preview.items.slice(0, 6).map((item, idx) => (
          <BatchPreviewRow key={`${item.email ?? 'item'}-${idx}`} item={item} />
        ))}
        {preview.items.length > 6 ? <li className="mbot-agy-batch-preview__more">{t('agy.pool.batch.previewMore', { count: preview.items.length - 6 })}</li> : null}
      </ul>
    </div>
  );
}

function useBatchPasteImporter({
  onClose,
  onImported,
  onError,
}: {
  readonly onClose: () => void;
  readonly onImported: (message: string) => void;
  readonly onError: (message: string) => void;
}) {
  const [rawInput, setRawInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const preview = useMemo(() => (rawInput.trim() ? parseAntigravityBatchImportTokens(rawInput) : null), [rawInput]);

  const handleSubmit = async (): Promise<void> => {
    if (!daemonStore.importAntigravityTokens) return;
    setSubmitting(true);
    try {
      const res = await daemonStore.importAntigravityTokens(rawInput, labelInput.trim() || undefined);
      setRawInput('');
      setLabelInput('');
      onImported(formatBatchImportSummary(i18n.t('providers:agy.pool.batch.tokenImportDone'), res));
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : i18n.t('providers:agy.pool.batch.importTokenFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return { rawInput, setRawInput, labelInput, setLabelInput, submitting, preview, handleSubmit };
}

function BatchPasteImportBox(props: {
  readonly open: boolean;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onImported: (message: string) => void;
  readonly onError: (message: string) => void;
}) {
  const { t } = useTranslation('providers');
  const imp = useBatchPasteImporter(props);
  if (!props.open) return null;
  const validCount = imp.preview?.validCount ?? 0;

  return (
    <div className="mbot-agy-batch-box">
      <div className="mbot-agy-batch-box__head">
        <span className="mbot-eng-import-box__title"><KeyRound size={13} /><span>{t('agy.pool.batch.title')}</span></span>
        <Button type="button" variant="ghost" size="xs" disabled={imp.submitting} onClick={props.onClose}>
          <X size={12} /><span>{t('common.actions.collapse')}</span>
        </Button>
      </div>
      <Input size="sm" value={imp.labelInput} onChange={(e) => imp.setLabelInput(e.target.value)} placeholder={t('agy.pool.batch.labelPlaceholder')} aria-label={t('agy.pool.batch.labelAria')} />
      <Textarea rows={4} value={imp.rawInput} onChange={(e) => imp.setRawInput(e.target.value)} placeholder={t('agy.pool.batch.inputPlaceholder')} aria-label={t('agy.pool.batch.inputAria')} style={{ minHeight: 84, fontFamily: 'var(--font-mono)', fontSize: 12 }} />
      <BatchPreviewList preview={imp.preview} />
      <div className="mbot-agy-batch-box__actions">
        <Button type="button" variant="cta" size="sm" loading={imp.submitting} disabled={props.busy || imp.submitting || validCount === 0} onClick={() => void imp.handleSubmit()}>
          <Upload size={13} /><span>{validCount > 0 ? t('agy.pool.batch.importValidWithCount', { count: validCount }) : t('agy.pool.batch.importValid')}</span>
        </Button>
      </div>
    </div>
  );
}

interface PoolActionToolbarProps {
  readonly browserLoginRunning: boolean;
  readonly headlessOpen: boolean;
  readonly importingLocal: boolean;
  readonly pasteOpen: boolean;
  readonly anyBusy: boolean;
  readonly onBrowserLogin: () => void;
  readonly onCancelBrowserLogin: () => void;
  readonly onToggleHeadless: () => void;
  readonly onImportLocal: () => void;
  readonly onTogglePaste: () => void;
}

function PoolActionToolbar(p: PoolActionToolbarProps) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-pool__actions">
      <div className="mbot-agy-pool__actions-primary">
        <Button type="button" variant="cta" size="sm" loading={p.browserLoginRunning} disabled={p.anyBusy && !p.browserLoginRunning} onClick={p.onBrowserLogin}>
          {!p.browserLoginRunning ? <Globe size={13} /> : null}
          <span>{p.browserLoginRunning ? t('agy.pool.browserSigningIn') : t('agy.pool.browserAdd')}</span>
        </Button>
        {p.browserLoginRunning ? (
          <Button type="button" variant="secondary" size="sm" onClick={p.onCancelBrowserLogin}><X size={13} /><span>{t('agy.pool.cancelSignIn')}</span></Button>
        ) : null}
      </div>
      <div className="mbot-agy-pool__actions-secondary">
        <Button type="button" variant={p.headlessOpen ? 'primary' : 'secondary'} size="sm" disabled={p.anyBusy} onClick={p.onToggleHeadless}>
          <Terminal size={13} /><span>{t('agy.pool.headlessSignIn')}</span>
        </Button>
        <Button type="button" variant="secondary" size="sm" loading={p.importingLocal} disabled={p.anyBusy} onClick={p.onImportLocal}>
          {!p.importingLocal ? <Download size={13} /> : null}<span>{t('agy.pool.importLocal')}</span>
        </Button>
        <Button type="button" variant={p.pasteOpen ? 'primary' : 'secondary'} size="sm" disabled={p.anyBusy} onClick={p.onTogglePaste}>
          <KeyRound size={13} /><span>{t('agy.pool.pasteImport')}</span>
        </Button>
      </div>
    </div>
  );
}
async function runPoolUiAction(
  setFeedback: (fb: PoolFeedback) => void,
  work: () => Promise<string | null>,
  fallbackErr: string,
): Promise<void> {
  setFeedback(null);
  try {
    const msg = await work();
    if (msg) setFeedback({ tone: 'ok', text: msg });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : fallbackErr });
  }
}

function runAccountBusyAction(
  setFeedback: (fb: PoolFeedback) => void,
  setBusyIds: (updater: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void,
  accountId: string,
  work: () => Promise<string | null>,
  fallbackErr: string,
): void {
  void runPoolUiAction(setFeedback, async () => {
    setBusyIds((prev) => new Set(prev).add(accountId));
    try { return await work(); }
    finally { setBusyIds((prev) => { const n = new Set(prev); n.delete(accountId); return n; }); }
  }, fallbackErr);
}

function buildReorderedAccountIds(accounts: readonly AntigravityAccountSummary[], accountId: string, delta: -1 | 1): string[] | null {
  const idx = accounts.findIndex((a) => a.id === accountId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= accounts.length) return null;
  const nextIds = accounts.map((a) => a.id);
  [nextIds[idx], nextIds[targetIdx]] = [nextIds[targetIdx], nextIds[idx]];
  return nextIds;
}

function useAgyPoolAccountActions(setFeedback: (fb: PoolFeedback) => void) {
  const [busyAccountIds, setBusyAccountIds] = useState<ReadonlySet<string>>(() => new Set());
  const run = (account: AntigravityAccountSummary, work: () => Promise<string | null>, err: string) =>
    runAccountBusyAction(setFeedback, setBusyAccountIds, account.id, work, err);

  const handleTogglePause = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.updateAntigravityAccount) return null;
    await daemonStore.updateAntigravityAccount(account.id, { paused: !account.paused });
    return i18n.t(account.paused ? 'providers:agy.pool.actions.resumed' : 'providers:agy.pool.actions.paused', { name: account.email ?? account.label });
  }, i18n.t('providers:agy.pool.actions.updateStatusFailed'));
  const handleRefreshUsage = (account: AntigravityAccountSummary) => void runPoolUiAction(setFeedback, async () => {
    if (!daemonStore.refreshAntigravityAccountUsage) return null;
    const res = await daemonStore.refreshAntigravityAccountUsage(account.id);
    const name = account.email ?? account.label;
    const acc = res.account ?? res.snapshot.accounts.find((a) => a.id === account.id);
    if (acc?.verificationRequired) return i18n.t('providers:agy.pool.actions.verifyRequired', { name });
    if (acc?.lastError) throw new Error(i18n.t('providers:agy.pool.actions.refreshAccountFailed', { name, error: acc.lastError }));
    return i18n.t('providers:agy.pool.actions.refreshedQuota', { name });
  }, i18n.t('providers:agy.pool.actions.refreshQuotaFailed'));
  const handleLogout = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.logoutAntigravityAccount) return null;
    await daemonStore.logoutAntigravityAccount(account.id);
    return i18n.t('providers:agy.pool.actions.loggedOut', { name: account.email ?? account.label });
  }, i18n.t('providers:agy.pool.actions.logoutFailed'));
  const handleDelete = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.deleteAntigravityAccount) return null;
    await daemonStore.deleteAntigravityAccount(account.id);
    return i18n.t('providers:agy.pool.actions.removed', { name: account.email ?? account.label });
  }, i18n.t('providers:agy.pool.actions.removeFailed'));
  const handleRenameLabel = (account: AntigravityAccountSummary, label: string) => run(account, async () => {
    if (!daemonStore.updateAntigravityAccount) return null;
    await daemonStore.updateAntigravityAccount(account.id, { label });
    return i18n.t('providers:agy.pool.actions.renamed', { label });
  }, i18n.t('providers:agy.pool.actions.renameFailed'));
  const handleSetDefault = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.updateAntigravityAccount) return null;
    await daemonStore.updateAntigravityAccount(account.id, { setDefault: true });
    return i18n.t('providers:agy.pool.actions.setDefault', { name: account.email ?? account.label });
  }, i18n.t('providers:agy.pool.actions.setDefaultFailed'));
  const handleMoveAccount = (accounts: readonly AntigravityAccountSummary[], account: AntigravityAccountSummary, delta: -1 | 1) => {
    const nextIds = buildReorderedAccountIds(accounts, account.id, delta);
    if (!nextIds) return;
    run(account, async () => { await daemonStore.reorderAntigravityAccounts?.(nextIds); return null; }, i18n.t('providers:agy.pool.actions.reorderFailed'));
  };
  return { busyAccountIds, handleTogglePause, handleRefreshUsage, handleLogout, handleRenameLabel, handleDelete, handleSetDefault, handleMoveAccount };
}

function useAgyPoolSectionController() {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [headlessOpen, setHeadlessOpen] = useState(false);
  const [importingLocal, setImportingLocal] = useState(false);
  const [feedback, setFeedback] = useState<PoolFeedback>(null);
  const accountActions = useAgyPoolAccountActions(setFeedback);

  const handleBrowserLogin = () => void runPoolUiAction(setFeedback, async () => {
    if (!daemonStore.loginAntigravityAccountBrowser) return null;
    const res = await daemonStore.loginAntigravityAccountBrowser();
    return i18n.t('providers:agy.pool.actions.browserLoggedIn', { name: res.account.email ?? res.account.label });
  }, i18n.t('providers:agy.pool.actions.browserLoginFailed'));

  const handleCancelLogin = () => void runPoolUiAction(setFeedback, async () => {
    if (!daemonStore.cancelAntigravityBrowserLogin) return null;
    const res = await daemonStore.cancelAntigravityBrowserLogin();
    return res.cancelled ? i18n.t('providers:agy.pool.actions.browserLoginCancelled') : null;
  }, i18n.t('providers:agy.pool.actions.cancelBrowserLoginFailed'));

  const handleImportLocal = async () => {
    if (!daemonStore.importLocalAntigravityAccounts) return;
    setImportingLocal(true);
    await runPoolUiAction(
      setFeedback,
      async () => formatBatchImportSummary(i18n.t('providers:agy.pool.batch.localImportDone'), await daemonStore.importLocalAntigravityAccounts!()),
      i18n.t('providers:agy.pool.actions.importLocalFailed'),
    );
    setImportingLocal(false);
  };

  const handleStrategyChange = (strategy: AgyPoolStrategy) => void runPoolUiAction(setFeedback, async () => {
    await daemonStore.updateAntigravityPoolStrategy?.(strategy);
    return null;
  }, i18n.t('providers:agy.pool.actions.updateStrategyFailed'));

  return {
    pasteOpen, setPasteOpen, headlessOpen, setHeadlessOpen, importingLocal, feedback, setFeedback,
    ...accountActions, handleBrowserLogin, handleCancelLogin, handleImportLocal, handleStrategyChange,
  };
}

function AgyPoolHeader({
  accountCount,
  strategy,
  onStrategyChange,
}: {
  readonly accountCount: number;
  readonly strategy: AgyPoolStrategy;
  readonly onStrategyChange: (next: AgyPoolStrategy) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-pool__head">
      <div className="mbot-agy-pool__title-wrap">
        <Layers size={14} />
        <h4 className="mbot-agy-pool__title">{t('agy.pool.title')}</h4>
        <Badge tone={accountCount > 0 ? 'ok' : 'neutral'} size="xs">{t('agy.pool.accountCount', { count: accountCount })}</Badge>
      </div>
      {accountCount >= 2 ? (
        <div className="mbot-agy-pool__strategy">
          <span className="mbot-agy-pool__strategy-label">{t('agy.pool.strategyLabel')}</span>
          <SegmentedControl size="xs" ariaLabel={t('agy.pool.strategyAria')} options={STRATEGY_OPTIONS} value={strategy} onChange={onStrategyChange} />
        </div>
      ) : null}
    </div>
  );
}

interface AgyPoolAccountsBodyProps {
  readonly accounts: readonly AntigravityAccountSummary[];
  readonly visibleAccounts: readonly AntigravityAccountSummary[];
  readonly loading: boolean;
  readonly reorderDisabled: boolean;
  readonly busyAccountIds: ReadonlySet<string>;
  readonly refreshingIds: readonly string[];
  readonly onResetFilters: () => void;
  readonly onRenameLabel: (account: AntigravityAccountSummary, label: string) => void;
  readonly onTogglePause: (account: AntigravityAccountSummary) => void;
  readonly onRefreshUsage: (account: AntigravityAccountSummary) => void;
  readonly onLogout: (account: AntigravityAccountSummary) => void;
  readonly onDelete: (account: AntigravityAccountSummary) => void;
  readonly onSetDefault: (account: AntigravityAccountSummary) => void;
  readonly onMoveAccount: (accounts: readonly AntigravityAccountSummary[], account: AntigravityAccountSummary, delta: -1 | 1) => void;
}

function AgyPoolAccountsBody(p: AgyPoolAccountsBodyProps) {
  const { t } = useTranslation('providers');
  if (p.accounts.length === 0) return <div className="mbot-agy-pool__empty">{p.loading ? t('agy.pool.loadingPool') : t('agy.pool.emptyPool')}</div>;
  if (p.visibleAccounts.length === 0) return <AgyAccountFilteredEmpty onReset={p.onResetFilters} />;
  return (
    <div className="mbot-agy-pool__list" role="list" aria-label={t('agy.pool.accountsListAria')}>
      {p.visibleAccounts.map((account, index) => (
        <AgyAccountCard
          key={account.id} account={account} index={index} total={p.visibleAccounts.length}
          reorderDisabled={p.reorderDisabled} busy={p.busyAccountIds.has(account.id)} refreshing={p.refreshingIds.includes(account.id)}
          onMoveUp={(acc) => { if (!p.reorderDisabled) p.onMoveAccount(p.accounts, acc, -1); }}
          onMoveDown={(acc) => { if (!p.reorderDisabled) p.onMoveAccount(p.accounts, acc, 1); }}
          onSetDefault={p.onSetDefault} onRenameLabel={p.onRenameLabel} onTogglePause={p.onTogglePause}
          onRefreshUsage={p.onRefreshUsage} onLogout={p.onLogout} onDelete={p.onDelete}
        />
      ))}
    </div>
  );
}

async function saveAgyAllocationsAction(
  payload: UpdateAgyAllocationsInput,
  setFeedback: (fb: PoolFeedback) => void,
): Promise<boolean> {
  if (!daemonStore.updateAntigravityAllocations) return false;
  setFeedback(null);
  try {
    return await daemonStore.updateAntigravityAllocations(payload);
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:agy.pool.actions.saveAllocationsFailed') });
    return false;
  }
}

function AgyPoolFeedbackBanner({
  browserLoginError,
  feedback,
}: {
  readonly browserLoginError: string | null;
  readonly feedback: PoolFeedback;
}) {
  if (feedback) return <div className={`mbot-eng-feedback mbot-eng-feedback--${feedback.tone}`}>{feedback.text}</div>;
  if (browserLoginError) return <div className="mbot-eng-feedback mbot-eng-feedback--danger">{browserLoginError}</div>;
  return null;
}

export function AgyAccountsSection() {
  const { t } = useTranslation('providers');
  const accounts = useDaemonStore((s) => s.agyAccounts);
  const strategy = useDaemonStore((s) => s.agyPoolStrategy);
  const loading = useDaemonStore((s) => s.agyAccountsLoading);
  const refreshingIds = useDaemonStore((s) => s.agyRefreshingAccountIds);
  const browserLoginRunning = useDaemonStore((s) => s.agyBrowserLoginRunning);
  const browserLoginError = useDaemonStore((s) => s.agyBrowserLoginError);
  const headlessLogin = useDaemonStore((s) => s.agyHeadlessLogin);
  const ctrl = useAgyPoolSectionController();
  const listFilter = useAgyAccountListFilter(accounts);
  const headlessVisible = ctrl.headlessOpen || Boolean(headlessLogin?.running);
  const anyBusy = ctrl.importingLocal || browserLoginRunning;

  return (
    <section className="mbot-agy-pool" aria-label={t('agy.pool.title')}>
      <AgyPoolHeader accountCount={accounts.length} strategy={strategy} onStrategyChange={ctrl.handleStrategyChange} />
      {strategy === 'model-weighted' ? <div className="mbot-agy-pool__strategy-hint">{t('agy.pool.modelWeightedHint')}</div> : null}
      <PoolActionToolbar
        browserLoginRunning={browserLoginRunning} headlessOpen={headlessVisible} importingLocal={ctrl.importingLocal}
        pasteOpen={ctrl.pasteOpen} anyBusy={anyBusy} onBrowserLogin={ctrl.handleBrowserLogin}
        onCancelBrowserLogin={ctrl.handleCancelLogin} onToggleHeadless={() => ctrl.setHeadlessOpen((v) => !v)}
        onImportLocal={() => void ctrl.handleImportLocal()} onTogglePaste={() => ctrl.setPasteOpen((v) => !v)}
      />
      <AgyHeadlessLoginBox
        open={headlessVisible} status={headlessLogin} busy={anyBusy} onClose={() => ctrl.setHeadlessOpen(false)}
        onSuccess={(text) => ctrl.setFeedback({ tone: 'ok', text })} onError={(text) => ctrl.setFeedback({ tone: 'danger', text })}
      />
      <BatchPasteImportBox
        open={ctrl.pasteOpen} busy={anyBusy} onClose={() => ctrl.setPasteOpen(false)}
        onImported={(text) => ctrl.setFeedback({ tone: 'ok', text })} onError={(text) => ctrl.setFeedback({ tone: 'danger', text })}
      />
      <AgyPoolFeedbackBanner browserLoginError={browserLoginError} feedback={ctrl.feedback} />
      {accounts.length > 0 ? (
        <>
          <AgyModelAllocationMatrix accounts={accounts} strategy={strategy} busy={anyBusy} onSave={(payload) => saveAgyAllocationsAction(payload, ctrl.setFeedback)} />
          <AgyAccountListControls state={listFilter.filterState} totalCount={accounts.length} visibleCount={listFilter.visibleAccounts.length} onChangeState={listFilter.setFilterState} onReset={listFilter.resetFilters} />
        </>
      ) : null}
      <AgyPoolAccountsBody
        accounts={accounts} visibleAccounts={listFilter.visibleAccounts} loading={loading} reorderDisabled={listFilter.reorderDisabled}
        busyAccountIds={ctrl.busyAccountIds} refreshingIds={refreshingIds} onResetFilters={listFilter.resetFilters}
        onRenameLabel={ctrl.handleRenameLabel} onTogglePause={ctrl.handleTogglePause} onRefreshUsage={ctrl.handleRefreshUsage}
        onLogout={ctrl.handleLogout} onDelete={ctrl.handleDelete} onSetDefault={ctrl.handleSetDefault} onMoveAccount={ctrl.handleMoveAccount}
      />
    </section>
  );
}
