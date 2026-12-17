/**
 * Purpose: Antigravity multi-account pool management panel (browser OAuth login/cancel, local ~/.gemini import, multi-token/JSON-array paste importer, strategy selector, and per-account cards).
 * Context: Mounted inside AntigravityDetailPane.tsx and hydrated by EnginesSettingsSection.tsx.
 * Exports/Usage: Export AgyAccountsSection from './AgyAccountsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./tokenAutocomplete.ts, ./AgyAccountCard.tsx.
 */
import { useMemo, useState } from 'react';
import { Download, Globe, KeyRound, Layers, Terminal, Upload, X } from 'lucide-react';
import { Badge, Button, Input, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  AgyPoolStrategy,
  AntigravityAccountSummary,
  ImportAgyBatchResult,
  UpdateAgyAllocationsInput,
} from '../../types/index.ts';
import { AgyAccountCard } from './AgyAccountCard.tsx';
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
  { value: 'model-weighted', label: '按模型比例' },
  { value: 'least-busy', label: '最少占用' },
  { value: 'round-robin', label: '轮询' },
  { value: 'order', label: '按顺序' },
];

function formatBatchImportSummary(prefix: string, res: ImportAgyBatchResult): string {
  const parts = [`新增 ${res.createdCount}`, `更新 ${res.updatedCount}`];
  if (res.failedCount > 0) parts.push(`失败 ${res.failedCount}`);
  return `${prefix}：共处理 ${res.importedCount} 个账号（${parts.join(' / ')}）。`;
}

function BatchPreviewRow({ item }: { readonly item: AntigravityBatchImportPreviewItem }) {
  return (
    <li className="mbot-agy-batch-preview__item">
      <Badge tone={item.ok ? 'ok' : 'danger'} size="xs">{item.ok ? '有效' : '无效'}</Badge>
      {item.email ? <span className="mbot-agy-batch-preview__email">{item.email}</span> : null}
      {item.maskedToken ? <code className="mbot-eng-preview__mono">{item.maskedToken}</code> : null}
      {item.error ? <span className="mbot-agy-batch-preview__err">{item.error}</span> : null}
    </li>
  );
}

function BatchPreviewList({ preview }: { readonly preview: AntigravityBatchTokenParseResult | null }) {
  if (!preview || preview.items.length === 0) return null;
  const toneClass = preview.validCount > 0 ? 'mbot-agy-batch-preview--ok' : 'mbot-agy-batch-preview--err';
  return (
    <div className={`mbot-agy-batch-preview ${toneClass}`}>
      <div className="mbot-agy-batch-preview__summary">
        <span>{`识别到 ${preview.items.length} 条记录，其中 ${preview.validCount} 条有效`}</span>
      </div>
      <ul className="mbot-agy-batch-preview__list">
        {preview.items.slice(0, 6).map((item, idx) => (
          <BatchPreviewRow key={`${item.email ?? 'item'}-${idx}`} item={item} />
        ))}
        {preview.items.length > 6 ? <li className="mbot-agy-batch-preview__more">{`… 还有 ${preview.items.length - 6} 条`}</li> : null}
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
      onImported(formatBatchImportSummary('Token 导入完成', res));
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : '导入 Antigravity Token 失败。');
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
  const imp = useBatchPasteImporter(props);
  if (!props.open) return null;
  const validCount = imp.preview?.validCount ?? 0;

  return (
    <div className="mbot-agy-batch-box">
      <div className="mbot-agy-batch-box__head">
        <span className="mbot-eng-import-box__title"><KeyRound size={13} /><span>批量粘贴 Token / OAuth JSON</span></span>
        <Button type="button" variant="ghost" size="xs" disabled={imp.submitting} onClick={props.onClose}>
          <X size={12} /><span>收起</span>
        </Button>
      </div>
      <Input size="sm" value={imp.labelInput} onChange={(e) => imp.setLabelInput(e.target.value)} placeholder="账号备注（可选，批量导入时可留空）" aria-label="Antigravity 账号备注" />
      <Textarea rows={4} value={imp.rawInput} onChange={(e) => imp.setRawInput(e.target.value)} placeholder="支持每行一个 refresh_token（如 1//0g...）、单个 OAuth JSON 对象，或 JSON 数组 [...]" aria-label="批量粘贴 Antigravity Token 输入框" style={{ minHeight: 84, fontFamily: 'var(--font-mono)', fontSize: 12 }} />
      <BatchPreviewList preview={imp.preview} />
      <div className="mbot-agy-batch-box__actions">
        <Button type="button" variant="cta" size="sm" loading={imp.submitting} disabled={props.busy || imp.submitting || validCount === 0} onClick={() => void imp.handleSubmit()}>
          <Upload size={13} /><span>{`导入有效账号${validCount > 0 ? ` (${validCount})` : ''}`}</span>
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
  return (
    <div className="mbot-agy-pool__actions">
      <Button type="button" variant="cta" size="sm" loading={p.browserLoginRunning} disabled={p.anyBusy && !p.browserLoginRunning} onClick={p.onBrowserLogin}>
        {!p.browserLoginRunning ? <Globe size={13} /> : null}
        <span>{p.browserLoginRunning ? '浏览器登录中…' : '浏览器登录添加'}</span>
      </Button>
      {p.browserLoginRunning ? (
        <Button type="button" variant="secondary" size="sm" onClick={p.onCancelBrowserLogin}><X size={13} /><span>取消登录</span></Button>
      ) : null}
      <Button type="button" variant={p.headlessOpen ? 'primary' : 'secondary'} size="sm" disabled={p.anyBusy} onClick={p.onToggleHeadless}>
        <Terminal size={13} /><span>无头授权码登录</span>
      </Button>
      <Button type="button" variant="secondary" size="sm" loading={p.importingLocal} disabled={p.anyBusy} onClick={p.onImportLocal}>
        {!p.importingLocal ? <Download size={13} /> : null}<span>从本机导入</span>
      </Button>
      <Button type="button" variant={p.pasteOpen ? 'primary' : 'secondary'} size="sm" disabled={p.anyBusy} onClick={p.onTogglePaste}>
        <KeyRound size={13} /><span>粘贴 Token / JSON 导入</span>
      </Button>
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
    return `${account.paused ? '已恢复' : '已暂停'}账号「${account.email ?? account.label}」。`;
  }, '更新账号状态失败。');
  const handleRefreshUsage = (account: AntigravityAccountSummary) => void runPoolUiAction(setFeedback, async () => {
    if (!daemonStore.refreshAntigravityAccountUsage) return null;
    const res = await daemonStore.refreshAntigravityAccountUsage(account.id);
    const label = account.email ?? account.label;
    const acc = res.account ?? res.snapshot.accounts.find((a) => a.id === account.id);
    if (acc?.verificationRequired) return `「${label}」需要完成安全验证。`;
    if (acc?.lastError) throw new Error(`「${label}」刷新失败：${acc.lastError}`);
    return `已刷新「${label}」额度。`;
  }, '刷新账号额度失败。');
  const handleLogout = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.logoutAntigravityAccount) return null;
    await daemonStore.logoutAntigravityAccount(account.id);
    return `已登出账号「${account.email ?? account.label}」。`;
  }, '登出账号失败。');
  const handleDelete = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.deleteAntigravityAccount) return null;
    await daemonStore.deleteAntigravityAccount(account.id);
    return `已移除账号「${account.email ?? account.label}」。`;
  }, '移除账号失败。');
  const handleRenameLabel = (account: AntigravityAccountSummary, label: string) => run(account, async () => {
    if (!daemonStore.updateAntigravityAccount) return null;
    await daemonStore.updateAntigravityAccount(account.id, { label });
    return `已更新账号备注为「${label}」。`;
  }, '更新账号备注失败。');
  const handleSetDefault = (account: AntigravityAccountSummary) => run(account, async () => {
    if (!daemonStore.updateAntigravityAccount) return null;
    await daemonStore.updateAntigravityAccount(account.id, { setDefault: true });
    return `已将「${account.email ?? account.label}」设为默认账号。`;
  }, '设置默认账号失败。');
  const handleMoveAccount = (accounts: readonly AntigravityAccountSummary[], account: AntigravityAccountSummary, delta: -1 | 1) => {
    const nextIds = buildReorderedAccountIds(accounts, account.id, delta);
    if (!nextIds) return;
    run(account, async () => { await daemonStore.reorderAntigravityAccounts?.(nextIds); return null; }, '调整账号顺序失败。');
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
    return `已通过浏览器登录账号（${res.account.email ?? res.account.label}）。`;
  }, '浏览器登录 Antigravity 失败。');

  const handleCancelLogin = () => void runPoolUiAction(setFeedback, async () => {
    if (!daemonStore.cancelAntigravityBrowserLogin) return null;
    const res = await daemonStore.cancelAntigravityBrowserLogin();
    return res.cancelled ? '已取消浏览器登录。' : null;
  }, '取消浏览器登录失败。');

  const handleImportLocal = async () => {
    if (!daemonStore.importLocalAntigravityAccounts) return;
    setImportingLocal(true);
    await runPoolUiAction(setFeedback, async () => formatBatchImportSummary('本机账号导入完成', await daemonStore.importLocalAntigravityAccounts!()), '导入本机 Antigravity 账号失败。');
    setImportingLocal(false);
  };

  const handleStrategyChange = (strategy: AgyPoolStrategy) => void runPoolUiAction(setFeedback, async () => {
    await daemonStore.updateAntigravityPoolStrategy?.(strategy);
    return null;
  }, '更新调度策略失败。');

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
  return (
    <div className="mbot-agy-pool__head">
      <div className="mbot-agy-pool__title-wrap">
        <Layers size={14} />
        <h4 className="mbot-agy-pool__title">Antigravity 多账号池</h4>
        <Badge tone={accountCount > 0 ? 'ok' : 'neutral'} size="xs">{`${accountCount} 个账号`}</Badge>
      </div>
      {accountCount >= 2 ? (
        <div className="mbot-agy-pool__strategy">
          <span className="mbot-agy-pool__strategy-label">调度策略</span>
          <SegmentedControl size="xs" ariaLabel="Antigravity 账号池调度策略" options={STRATEGY_OPTIONS} value={strategy} onChange={onStrategyChange} />
        </div>
      ) : null}
    </div>
  );
}

function AgyPoolAccountsBody({
  accounts, loading, busyAccountIds, refreshingIds, onRenameLabel, onTogglePause, onRefreshUsage, onLogout, onDelete, onSetDefault, onMoveAccount,
}: {
  readonly accounts: readonly AntigravityAccountSummary[];
  readonly loading: boolean;
  readonly busyAccountIds: ReadonlySet<string>;
  readonly refreshingIds: readonly string[];
  readonly onRenameLabel: (account: AntigravityAccountSummary, label: string) => void;
  readonly onTogglePause: (account: AntigravityAccountSummary) => void;
  readonly onRefreshUsage: (account: AntigravityAccountSummary) => void;
  readonly onLogout: (account: AntigravityAccountSummary) => void;
  readonly onDelete: (account: AntigravityAccountSummary) => void;
  readonly onSetDefault: (account: AntigravityAccountSummary) => void;
  readonly onMoveAccount: (accounts: readonly AntigravityAccountSummary[], account: AntigravityAccountSummary, delta: -1 | 1) => void;
}) {
  if (accounts.length === 0) {
    return (
      <div className="mbot-agy-pool__empty">
        {loading
          ? '正在读取 Antigravity 账号池…'
          : '尚未添加 Antigravity 账号：点击上方「浏览器登录添加」、「无头授权码登录」、「从本机导入」，或「粘贴 Token / JSON 导入」开始使用。'}
      </div>
    );
  }
  return (
    <div className="mbot-agy-pool__list" role="list" aria-label="Antigravity 账号列表">
      {accounts.map((account, index) => (
        <AgyAccountCard
          key={account.id}
          account={account}
          index={index}
          total={accounts.length}
          busy={busyAccountIds.has(account.id)}
          refreshing={refreshingIds.includes(account.id)}
          onMoveUp={(acc) => onMoveAccount(accounts, acc, -1)}
          onMoveDown={(acc) => onMoveAccount(accounts, acc, 1)}
          onSetDefault={onSetDefault}
          onRenameLabel={onRenameLabel}
          onTogglePause={onTogglePause}
          onRefreshUsage={onRefreshUsage}
          onLogout={onLogout}
          onDelete={onDelete}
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
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '保存账号分配比例失败。' });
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
  const accounts = useDaemonStore((s) => s.agyAccounts);
  const strategy = useDaemonStore((s) => s.agyPoolStrategy);
  const loading = useDaemonStore((s) => s.agyAccountsLoading);
  const refreshingIds = useDaemonStore((s) => s.agyRefreshingAccountIds);
  const browserLoginRunning = useDaemonStore((s) => s.agyBrowserLoginRunning);
  const browserLoginError = useDaemonStore((s) => s.agyBrowserLoginError);
  const headlessLogin = useDaemonStore((s) => s.agyHeadlessLogin);
  const ctrl = useAgyPoolSectionController();
  const headlessVisible = ctrl.headlessOpen || Boolean(headlessLogin?.running);
  const anyBusy = ctrl.importingLocal || browserLoginRunning;

  return (
    <section className="mbot-agy-pool" aria-label="Antigravity 多账号池">
      <AgyPoolHeader accountCount={accounts.length} strategy={strategy} onStrategyChange={ctrl.handleStrategyChange} />
      {strategy === 'model-weighted' ? (
        <div className="mbot-agy-pool__strategy-hint">
          新建对话按各模型配置比例分配账号，绑定后全程固定单号以最大化 Token 缓存命中率，仅在额度耗尽或不可用时自动切换。
        </div>
      ) : null}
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
        <AgyModelAllocationMatrix accounts={accounts} strategy={strategy} busy={anyBusy} onSave={(payload) => saveAgyAllocationsAction(payload, ctrl.setFeedback)} />
      ) : null}
      <AgyPoolAccountsBody
        accounts={accounts} loading={loading} busyAccountIds={ctrl.busyAccountIds} refreshingIds={refreshingIds}
        onRenameLabel={ctrl.handleRenameLabel} onTogglePause={ctrl.handleTogglePause} onRefreshUsage={ctrl.handleRefreshUsage}
        onLogout={ctrl.handleLogout} onDelete={ctrl.handleDelete} onSetDefault={ctrl.handleSetDefault} onMoveAccount={ctrl.handleMoveAccount}
      />
    </section>
  );
}
