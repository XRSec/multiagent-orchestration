/**
 * Purpose: Responsive Drawer UI for Git Worktree auto-isolation toggle, quick creation, orphan cleanup, and safe/force removal.
 * Context: Opened from WorkspaceHubPane header toolbar for the active conversation cwd; calls T127 REST endpoints via worktreeClient.ts.
 * Exports/Usage: Export WorktreeCleanupDrawer and WorktreeCleanupDrawerProps from './WorktreeCleanupDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../api/worktreeClient.ts, ./worktreePanelModel.ts.
 */
import { useCallback, useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, GitBranch, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { i18n, subscribeUiLocale } from '../../i18n/index.ts';
import { DaemonApiError } from '../../api/daemonClient.ts';
import {
  createWorkspaceWorktree, listWorkspaceWorktrees, pruneWorkspaceWorktrees, removeWorkspaceWorktree,
  type ManagedWorktreeInfo, type WorktreeListSnapshot,
} from '../../api/worktreeClient.ts';
import { Badge, Button, Drawer, Input, Switch } from '../../components/ui/index.ts';
import {
  formatShortWorktreePath, formatWorktreeBranchBadge, partitionManagedWorktrees,
  readWorktreeIsolationPreference, summarizeWorktreeCleanupStatus, writeWorktreeIsolationPreference,
} from './worktreePanelModel.ts';

export interface WorktreeCleanupDrawerProps {
  readonly open: boolean;
  readonly cwd: string;
  readonly baseUrl?: string;
  readonly initialSnapshot?: WorktreeListSnapshot | null;
  readonly onClose: () => void;
  readonly onCreatedWorktree?: (created: ManagedWorktreeInfo) => void;
  readonly fetchImpl?: typeof globalThis.fetch;
}

type Feedback = { readonly tone: 'ok' | 'warn' | 'danger'; readonly text: string } | null;

const CARD_STYLE: CSSProperties = {
  border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-composer)',
  padding: '10px 12px', backgroundColor: 'var(--bg-surface)', display: 'flex', flexDirection: 'column', gap: 8,
};
const MONO_PATH_STYLE: CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-tertiary)', wordBreak: 'break-all' };
const OK_FEEDBACK_STYLE: CSSProperties = { borderColor: 'var(--status-ok)', backgroundColor: 'var(--status-ok-soft)', color: 'var(--status-ok)' };

function isDirtyConflictError(err: unknown): boolean {
  return err instanceof DaemonApiError && (err.status === 409 || err.code === 'DIRTY_WORKTREE');
}

function getErrorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function WorktreeCreateForm({ busy, disabled, onCreate }: {
  busy: boolean;
  disabled: boolean;
  onCreate: (taskLabel: string, branchName: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('workspace');
  const [taskLabel, setTaskLabel] = useState('');
  const [branchName, setBranchName] = useState('');
  const canSubmit = !disabled && !busy && (taskLabel.trim().length > 0 || branchName.trim().length > 0);
  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (!canSubmit) return;
    void onCreate(taskLabel.trim(), branchName.trim()).then((ok) => {
      if (ok) { setTaskLabel(''); setBranchName(''); }
    });
  };
  return (
    <form style={CARD_STYLE} onSubmit={handleSubmit}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{t('worktree.quickCreateTitle')}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        <Input size="sm" value={taskLabel} onChange={(e) => setTaskLabel(e.target.value)} placeholder={t('worktree.taskLabelPlaceholder')} aria-label={t('worktree.taskLabelAria')} data-testid="worktree-task-label-input" style={{ minWidth: 130 }} />
        <Input size="sm" value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder={t('worktree.branchPlaceholder')} aria-label={t('worktree.branchAria')} data-testid="worktree-branch-input" style={{ minWidth: 120 }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button type="submit" variant="primary" size="sm" disabled={!canSubmit} loading={busy} data-testid="worktree-create-btn">
          <Plus size={13} aria-hidden="true" />
          <span>{t('worktree.createBtn')}</span>
        </Button>
      </div>
    </form>
  );
}

function OrphanCleanupBar({ orphanCount, summaryText, busy, disabled, onPrune, onRefresh }: {
  orphanCount: number;
  summaryText: string;
  busy: boolean;
  disabled: boolean;
  onPrune: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div style={CARD_STYLE} data-testid="worktree-orphan-bar">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t('worktree.orphanSectionTitle')}</span>
          <Badge tone={orphanCount > 0 ? 'warn' : 'neutral'} size="xs" data-testid="worktree-orphan-count">{t('worktree.orphanBadge', { count: orphanCount })}</Badge>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Button variant="ghost" size="xs" iconOnly aria-label={t('worktree.refreshAria')} disabled={disabled || busy} onClick={onRefresh} data-testid="worktree-refresh-btn">
            <RefreshCw size={13} aria-hidden="true" />
          </Button>
          <Button variant="secondary" size="xs" disabled={disabled || busy} onClick={onPrune} data-testid="worktree-prune-orphans-btn">
            <span>{t('worktree.pruneBtn')}</span>
          </Button>
        </div>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{summaryText}</div>
    </div>
  );
}

function MainWorktreeCard({ entry, repoRoot }: { entry: ManagedWorktreeInfo; repoRoot?: string }) {
  const { t } = useTranslation('workspace');
  return (
    <div style={{ ...CARD_STYLE, gap: 4 }} data-testid="worktree-main-row">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <GitBranch size={13} aria-hidden="true" />
          <Badge tone="accent" size="xs" mono>{formatWorktreeBranchBadge(entry)}</Badge>
          <Badge tone="info" size="xs"><ShieldCheck size={11} aria-hidden="true" /> {t('worktree.mainWorkspaceBadge')}</Badge>
        </div>
        {entry.isDirty ? <Badge tone="warn" size="xs">{t('worktree.dirtyBadge')}</Badge> : null}
      </div>
      <div style={MONO_PATH_STYLE} title={entry.path}>{formatShortWorktreePath(entry.path, repoRoot)}</div>
    </div>
  );
}

function IsolatedWorktreeRow({ entry, repoRoot, busy, confirmForce, onDelete, onConfirmForce, onCancelForce }: {
  entry: ManagedWorktreeInfo;
  repoRoot?: string;
  busy: boolean;
  confirmForce: boolean;
  onDelete: () => void;
  onConfirmForce: () => void;
  onCancelForce: () => void;
}) {
  const { t } = useTranslation(['workspace', 'common']);
  const branchBadge = formatWorktreeBranchBadge(entry);
  return (
    <div style={{ ...CARD_STYLE, gap: 6 }} data-testid="worktree-isolated-row">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <GitBranch size={13} aria-hidden="true" />
          <Badge tone="neutral" size="xs" mono>{branchBadge}</Badge>
          <Badge tone={entry.isDirty ? 'warn' : 'ok'} size="xs">{entry.isDirty ? t('workspace:worktree.dirtyBadge') : t('workspace:worktree.cleanBadge')}</Badge>
          {entry.isOrphanPreparing ? <Badge tone="danger" size="xs">{t('workspace:worktree.orphanBadgeShort')}</Badge> : null}
        </div>
        <Button variant="ghost" size="xs" disabled={busy} onClick={onDelete} aria-label={t('workspace:worktree.deleteAria', { branch: branchBadge })} data-testid="worktree-delete-btn">
          <Trash2 size={12} aria-hidden="true" />
          <span>{t('common:delete')}</span>
        </Button>
      </div>
      <div style={MONO_PATH_STYLE} title={entry.path}>{formatShortWorktreePath(entry.path, repoRoot)}</div>
      {confirmForce ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 4, borderTop: '1px solid var(--border-subtle)', flexWrap: 'wrap' }} data-testid="worktree-force-confirm">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--status-danger)' }}>
            <AlertTriangle size={12} aria-hidden="true" /> {t('workspace:worktree.forceConfirmPrompt')}
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button variant="ghost" size="xs" disabled={busy} onClick={onCancelForce} data-testid="worktree-force-cancel-btn">{t('common:cancel')}</Button>
            <Button variant="danger" size="xs" disabled={busy} onClick={onConfirmForce} data-testid="worktree-force-confirm-btn">{t('workspace:worktree.forceDeleteBtn')}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function useWorktreeActions(params: {
  cwd: string; baseUrl: string; repoRoot?: string; fetchImpl?: typeof globalThis.fetch;
  onCreatedWorktree?: (created: ManagedWorktreeInfo) => void; refresh: () => Promise<void>;
  setBusy: (v: boolean) => void; setFeedback: (fb: Feedback) => void; setForceConfirmPath: (p: string | null) => void;
}) {
  const { cwd, baseUrl, repoRoot, fetchImpl, onCreatedWorktree, refresh, setBusy, setFeedback, setForceConfirmPath } = params;
  const runOp = async (fn: () => Promise<boolean>, fallbackErr: string, onError?: (err: unknown) => boolean): Promise<boolean> => {
    setBusy(true); setFeedback(null);
    try { return await fn(); } catch (err) {
      if (!onError?.(err)) setFeedback({ tone: 'danger', text: getErrorText(err, fallbackErr) });
      return false;
    } finally { setBusy(false); }
  };
  const handleCreate = (taskLabel: string, branchName: string) => runOp(async () => {
    const created = await createWorkspaceWorktree(baseUrl, { cwd, ...(taskLabel ? { taskLabel } : {}), ...(branchName ? { branchName } : {}) }, fetchImpl);
    onCreatedWorktree?.(created);
    setFeedback({ tone: 'ok', text: i18n.t('workspace:worktree.createdToast', { branch: formatWorktreeBranchBadge(created) }) });
    await refresh();
    return true;
  }, i18n.t('workspace:worktree.createFailed'));
  const handlePrune = () => runOp(async () => {
    const res = await pruneWorkspaceWorktrees(baseUrl, cwd, fetchImpl);
    const names = res.reclaimed.map((item) => formatShortWorktreePath(item, res.repoRoot)).join(i18n.t('workspace:utils.listSeparator'));
    setFeedback({ tone: 'ok', text: res.reclaimed.length > 0 ? i18n.t('workspace:worktree.prunedToast', { count: res.reclaimed.length, names }) : i18n.t('workspace:worktree.nothingToPrune') });
    await refresh();
    return true;
  }, i18n.t('workspace:worktree.pruneFailed'));
  const handleRemove = (worktreePath: string, force: boolean) => runOp(async () => {
    await removeWorkspaceWorktree(baseUrl, { cwd, repoRoot, worktreePath, force }, fetchImpl);
    setForceConfirmPath(null);
    setFeedback({ tone: 'ok', text: i18n.t('workspace:worktree.removedToast', { path: formatShortWorktreePath(worktreePath, repoRoot) }) });
    await refresh();
    return true;
  }, i18n.t('workspace:worktree.removeFailed'), (err) => {
    if (force || !isDirtyConflictError(err)) return false;
    setForceConfirmPath(worktreePath);
    setFeedback({ tone: 'warn', text: i18n.t('workspace:worktree.dirtyConfirmError') });
    return true;
  });
  return { handleCreate, handlePrune, handleRemove };
}

function useWorktreeDrawerState(props: Pick<WorktreeCleanupDrawerProps, 'open' | 'cwd' | 'baseUrl' | 'initialSnapshot' | 'onCreatedWorktree' | 'fetchImpl'>) {
  const { open, cwd, baseUrl = '', initialSnapshot, onCreatedWorktree, fetchImpl } = props;
  const [snapshot, setSnapshot] = useState<WorktreeListSnapshot | null>(initialSnapshot ?? null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [forceConfirmPath, setForceConfirmPath] = useState<string | null>(null);
  const [autoIsolate, setAutoIsolate] = useState(() => readWorktreeIsolationPreference());
  const refresh = useCallback(async () => {
    if (!cwd.trim()) return;
    setLoading(true);
    try { setSnapshot(await listWorkspaceWorktrees(baseUrl, cwd, fetchImpl)); }
    catch (err) { setFeedback({ tone: 'danger', text: getErrorText(err, i18n.t('workspace:worktree.loadFailed')) }); }
    finally { setLoading(false); }
  }, [baseUrl, cwd, fetchImpl]);
  useEffect(() => { if (initialSnapshot !== undefined) setSnapshot(initialSnapshot); }, [initialSnapshot]);
  useEffect(() => { if (open && cwd.trim() && initialSnapshot === undefined) void refresh(); }, [open, cwd, initialSnapshot, refresh]);
  const toggleIsolation = (next: boolean): void => setAutoIsolate(writeWorktreeIsolationPreference(next));
  const actions = useWorktreeActions({ cwd, baseUrl, repoRoot: snapshot?.repoRoot, fetchImpl, onCreatedWorktree, refresh, setBusy, setFeedback, setForceConfirmPath });
  return { snapshot, loading, busy, feedback, forceConfirmPath, setForceConfirmPath, autoIsolate, toggleIsolation, refresh, ...actions };
}

export function WorktreeCleanupDrawer(props: WorktreeCleanupDrawerProps) {
  const { open, cwd, onClose } = props;
  const state = useWorktreeDrawerState(props);
  const [, setLocaleTick] = useState(0);
  useEffect(() => subscribeUiLocale(() => setLocaleTick((n) => n + 1)), []);
  const { main, isolated } = partitionManagedWorktrees(state.snapshot?.worktrees ?? []);
  const status = summarizeWorktreeCleanupStatus(state.snapshot);
  const noCwd = cwd.trim().length === 0;
  return (
    <Drawer open={open} onClose={onClose} title={i18n.t('workspace:worktree.drawerTitle')} subtitle={cwd || i18n.t('workspace:hub.noCwdBound')} width={440}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="worktree-cleanup-drawer">
        <div style={CARD_STYLE}>
          <Switch checked={state.autoIsolate} onCheckedChange={state.toggleIsolation} label={i18n.t('workspace:worktree.autoIsolateSwitch')} data-testid="worktree-isolation-toggle" />
        </div>
        <WorktreeCreateForm busy={state.busy} disabled={noCwd} onCreate={state.handleCreate} />
        <OrphanCleanupBar orphanCount={status.orphanCount} summaryText={status.summaryText} busy={state.busy || state.loading} disabled={noCwd} onPrune={() => void state.handlePrune()} onRefresh={() => void state.refresh()} />
        {state.feedback ? <div className="mbot-hub-error" role="status" style={state.feedback.tone === 'ok' ? OK_FEEDBACK_STYLE : undefined}>{state.feedback.text}</div> : null}
        {main ? <MainWorktreeCard entry={main} repoRoot={state.snapshot?.repoRoot} /> : null}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{i18n.t('workspace:worktree.isolatedListHeader', { count: isolated.length })}</div>
          {isolated.length === 0 ? (
            <div className="mbot-hub-empty">{noCwd ? i18n.t('workspace:worktree.bindCwdFirst') : state.loading ? i18n.t('workspace:worktree.loadingList') : i18n.t('workspace:worktree.emptyIsolated')}</div>
          ) : isolated.map((entry) => (
            <IsolatedWorktreeRow key={entry.path} entry={entry} repoRoot={state.snapshot?.repoRoot} busy={state.busy} confirmForce={state.forceConfirmPath === entry.path} onDelete={() => void state.handleRemove(entry.path, false)} onConfirmForce={() => void state.handleRemove(entry.path, true)} onCancelForce={() => state.setForceConfirmPath(null)} />
          ))}
        </div>
      </div>
    </Drawer>
  );
}
