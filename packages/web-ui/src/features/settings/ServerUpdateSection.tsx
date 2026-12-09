/**
 * Purpose: Settings「守护进程」server version/git metadata and explicit non-HMR rebuild/update-restart controls.
 * Context: Replaces dev HMR workflows with deterministic UI rebuild + Daemon reload (preserving Broker sessions) for local and remote servers.
 * Exports/Usage: Export ServerUpdateSection, ServerUpdateSectionProps, and pure formatters for testing.
 * Prerequisites: React 19, lucide-react, ../../api/runtimeUpdateClient.ts, ../../api/runtimeControlClient.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useState } from 'react';
import { GitBranch, Hammer, RefreshCw, RotateCw } from 'lucide-react';
import { Badge, Button, showToast } from '../../components/ui/index.ts';
import { waitForDaemonHealthRecovery } from '../../api/runtimeControlClient.ts';
import {
  fetchRuntimeUpdateStatus,
  triggerRuntimeUpdate,
  type RuntimeUpdateRecord,
  type RuntimeUpdateStatusSnapshot,
} from '../../api/runtimeUpdateClient.ts';
import { daemonStore } from '../../store/daemonStore.ts';

export interface ServerUpdateSectionProps {
  readonly daemonBaseUrl: string;
  readonly daemonPid: number | null;
  readonly initialStatus?: RuntimeUpdateStatusSnapshot | null;
}

export function formatServerGitSummary(status: RuntimeUpdateStatusSnapshot | null): string {
  if (!status) return '等待获取版本信息…';
  const branch = status.gitBranch?.trim() || 'HEAD';
  const commit = status.gitCommit?.trim() ? status.gitCommit.trim().slice(0, 8) : 'unknown';
  const ver = status.version ? `v${status.version.replace(/^v/i, '')}` : 'v0.1.0';
  const host = status.hostname ? `${status.hostname} · ` : '';
  return `${host}${ver} · ${branch} @ ${commit}`;
}

export function formatServerBuiltAt(iso: string | null | undefined): string {
  if (!iso) return '前端构建时间：未知';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return `前端构建：${iso}`;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `前端构建：${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatLastUpdateSummary(record: RuntimeUpdateRecord): string {
  const prev = record.previousCommit ? record.previousCommit.slice(0, 7) : '—';
  const next = record.nextCommit ? record.nextCommit.slice(0, 7) : '—';
  const statusText = record.status === 'succeeded' ? '上次更新成功' : '上次更新失败';
  return `${statusText} (${prev} → ${next})${record.error ? `：${record.error}` : ''}`;
}

async function runExplicitServerUpdate(params: {
  daemonBaseUrl: string;
  daemonPid: number | null;
  pull: boolean;
}): Promise<{ feedback: string; lastUpdate: RuntimeUpdateRecord }> {
  const res = await triggerRuntimeUpdate(params.daemonBaseUrl, { pull: params.pull, buildUi: true, restart: true });
  if (res.restarted) {
    const recovered = await waitForDaemonHealthRecovery(params.daemonBaseUrl, {
      previousPid: params.daemonPid, maxAttempts: 35, intervalMs: 400,
    });
    await daemonStore.bootstrap();
    const pidLabel = recovered?.daemonPid ? `PID ${recovered.daemonPid}` : '服务已恢复';
    return { feedback: `${params.pull ? '代码更新' : '前端重建'}并重启完成（${pidLabel}，Broker 会话已保留）。`, lastUpdate: res.lastUpdate };
  }
  return { feedback: `${params.pull ? '代码更新' : '前端重建'}已完成。`, lastUpdate: res.lastUpdate };
}

function useServerUpdateState(daemonBaseUrl: string, daemonPid: number | null, initialStatus?: RuntimeUpdateStatusSnapshot | null) {
  const [status, setStatus] = useState<RuntimeUpdateStatusSnapshot | null>(initialStatus ?? null);
  const [loading, setLoading] = useState(false);
  const [busyMode, setBusyMode] = useState<'idle' | 'build' | 'pull'>('idle');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadStatus = async (): Promise<void> => {
    setLoading(true);
    try { setStatus(await fetchRuntimeUpdateStatus(daemonBaseUrl)); setErrorMsg(null); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    if (initialStatus !== undefined) return;
    void loadStatus();
  }, [daemonBaseUrl]);

  const handleUpdate = async (pull: boolean): Promise<void> => {
    setBusyMode(pull ? 'pull' : 'build'); setErrorMsg(null); setFeedback(null);
    try {
      const outcome = await runExplicitServerUpdate({ daemonBaseUrl, daemonPid, pull });
      setFeedback(outcome.feedback);
      showToast({ kind: 'success', title: outcome.feedback });
      await loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      showToast({ kind: 'error', title: '服务端更新失败', detail: msg });
    } finally { setBusyMode('idle'); }
  };

  return { status, loading, busyMode, feedback, errorMsg, loadStatus, handleUpdate };
}

function ServerUpdateMetadataRow({ status, dirty }: { readonly status: RuntimeUpdateStatusSnapshot | null; readonly dirty: boolean }) {
  return (
    <div className="mbot-daemon-row" data-testid="server-update-metadata-row">
      <div className="mbot-daemon-row__main">
        <div className="mbot-daemon-row__title-line">
          <GitBranch size={13} aria-hidden="true" />
          <span className="mbot-daemon-row__title mbot-daemon-mono">{formatServerGitSummary(status)}</span>
          {dirty ? <Badge tone="warn" size="xs">工作区有未提交修改</Badge> : null}
        </div>
        <div className="mbot-daemon-row__sub">
          {formatServerBuiltAt(status?.webUiBuiltAt)}
          {status?.lastUpdate ? ` · ${formatLastUpdateSummary(status.lastUpdate)}` : ''}
        </div>
      </div>
    </div>
  );
}

function ServerUpdateActionsRow(props: {
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly busyMode: 'idle' | 'build' | 'pull';
  readonly feedback: string | null;
  readonly errorMsg: string | null;
  readonly onUpdate: (pull: boolean) => void;
}) {
  return (
    <div className="mbot-daemon-row mbot-daemon-row--column" data-testid="server-update-actions-row">
      <div className="mbot-daemon-row__main">
        <div className="mbot-daemon-row__title">显式构建与重启（无热更新）</div>
        <div className="mbot-daemon-row__sub">
          {props.dirty
            ? '检测到服务端 Git 工作区存在未提交改动，已禁用「拉取代码并更新重启」，仍可执行本地构建并重启。'
            : '更新静态前端并在保留 Broker 活跃会话的情况下平滑重启 Daemon。'}
        </div>
      </div>
      <div className="mbot-daemon-update-actions">
        <Button type="button" variant="secondary" size="sm" loading={props.busyMode === 'build'} disabled={props.busy} data-testid="server-rebuild-ui-btn" onClick={() => props.onUpdate(false)}>
          <Hammer size={13} aria-hidden="true" /><span>重新构建前端并重启</span>
        </Button>
        <Button type="button" variant="cta" size="sm" loading={props.busyMode === 'pull'} disabled={props.busy || props.dirty} data-testid="server-pull-update-btn" onClick={() => props.onUpdate(true)}>
          <RotateCw size={13} aria-hidden="true" /><span>拉取代码并更新重启</span>
        </Button>
      </div>
      {props.feedback ? <div className="mbot-daemon-inline-ok" role="status">{props.feedback}</div> : null}
      {props.errorMsg ? <div className="mbot-daemon-inline-error" role="alert">{props.errorMsg}</div> : null}
    </div>
  );
}

export function ServerUpdateSection(props: ServerUpdateSectionProps) {
  const st = useServerUpdateState(props.daemonBaseUrl, props.daemonPid, props.initialStatus);
  const busy = st.busyMode !== 'idle' || Boolean(st.status?.updating);
  const dirty = Boolean(st.status?.gitDirty);

  return (
    <section className="mbot-daemon-group" aria-label="服务端版本与更新" data-testid="server-update-section">
      <div className="mbot-daemon-group__head">
        <h3 className="mbot-daemon-group__title">服务端版本与更新</h3>
        <button type="button" className="mbot-daemon-link-btn" disabled={st.loading || busy} data-testid="server-update-refresh-btn" onClick={() => void st.loadStatus()}>
          <RefreshCw size={12} aria-hidden="true" /><span>{st.loading ? '刷新中…' : '刷新状态'}</span>
        </button>
      </div>
      <div className="mbot-daemon-list">
        <ServerUpdateMetadataRow status={st.status} dirty={dirty} />
        <ServerUpdateActionsRow dirty={dirty} busy={busy} busyMode={st.busyMode} feedback={st.feedback} errorMsg={st.errorMsg} onUpdate={(pull) => void st.handleUpdate(pull)} />
      </div>
    </section>
  );
}
