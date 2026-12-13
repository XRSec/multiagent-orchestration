/**
 * Purpose: Dedicated Paseo-style Daemon & Runtime settings page replacing nested diagnostics boxes.
 * Context: Houses header status pills, 3 flat hairline-grouped sections (Daemon, 代理运行时, 危险区域), log copy/open, and runtime modals.
 * Exports/Usage: Export DaemonSettingsSection from './DaemonSettingsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/runtimeControlClient.ts, ../../store/daemonStore.ts, ../file-viewer/fileViewerStore.ts.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Check, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { DaemonApiError } from '../../api/daemonClient.ts';
import {
  BrokerRestartConflictError,
  requestRestartBroker,
  requestRestartDaemon,
  waitForDaemonHealthRecovery,
} from '../../api/runtimeControlClient.ts';
import { Button, Input, Switch } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore } from '../../store/serverProfilesStore.ts';
import type { ConnectionStatus, DaemonHealthSnapshot, IdleReleaseSettings } from '../../types/index.ts';
import {
  isTauriDesktopRuntime,
  restartDaemon,
  restartDesktopBroker,
} from '../../utils/desktopBridge.ts';
import { openFileViewer } from '../file-viewer/fileViewerStore.ts';
import { useDaemonUrlForm } from '../sidebar/DaemonBrokerDiagnosticsPanel.tsx';
import { RUNTIME_SUPERVISOR_COPY, shouldConfirmBrokerRestart } from '../sidebar/runtimeProcessControlModel.ts';
import {
  DaemonBrokerRestartDialog,
  DaemonFullStatusDialog,
  IdleReleaseEditDialog,
  copyTextToClipboard,
} from './DaemonSettingsDialogs.tsx';
import {
  buildToggledIdleReleasePolicy,
  formatDaemonEndpoint,
  formatDaemonExampleUrl,
  formatDaemonVersion,
  formatIdleReleaseSummary,
  isIdleReleaseEnabled,
  resolveBrokerRuntimeState,
  resolveDaemonConnectionPill,
  resolveDaemonLogPath,
  resolveDaemonRuntimeState,
} from './daemonSettingsModel.ts';
import { isPureRemoteClient } from '../../utils/clientCapabilities.ts';
import { DaemonHostBanner } from './DaemonHostBanner.tsx';
import { useDaemonDesktopToggles } from './useDaemonDesktopToggles.ts';
import { ServerUpdateSection } from './ServerUpdateSection.tsx';
import './daemonSettings.css';

type BrokerRestartOutcome =
  | { readonly kind: 'restarted'; readonly message: string }
  | { readonly kind: 'conflict'; readonly activeSessions: number };

async function executeDaemonRestartFlow(daemonBaseUrl: string, health: DaemonHealthSnapshot | null, isDesktop: boolean): Promise<string> {
  let previousPid: number | null = health?.daemonPid ?? null;
  let usedDesktopFallback = false;
  try {
    const res = await requestRestartDaemon(daemonBaseUrl);
    previousPid = res.previousPid ?? previousPid;
  } catch (err) {
    if (!isDesktop) throw err;
    const desktopRes = await restartDaemon();
    if (!desktopRes) throw err;
    usedDesktopFallback = true;
  }
  const recovered = await waitForDaemonHealthRecovery(daemonBaseUrl, { previousPid });
  if (recovered) return RUNTIME_SUPERVISOR_COPY.daemonRestartSuccess(recovered.daemonPid);
  return usedDesktopFallback ? RUNTIME_SUPERVISOR_COPY.daemonRestartDesktopAccepted : RUNTIME_SUPERVISOR_COPY.daemonRestartPending;
}

async function runDesktopBrokerRestartFallback(force: boolean, originalErr: unknown): Promise<BrokerRestartOutcome> {
  const desktopRes = await restartDesktopBroker(force);
  if (!desktopRes) throw originalErr;
  if (!force && desktopRes.conflict) return { kind: 'conflict', activeSessions: desktopRes.activeSessions };
  if (!desktopRes.restarted) throw new Error(desktopRes.message || '重启 Broker 失败。');
  return { kind: 'restarted', message: RUNTIME_SUPERVISOR_COPY.brokerRestartSuccess(desktopRes.brokerPid) };
}

async function executeBrokerRestartFlow(daemonBaseUrl: string, force: boolean, isDesktop: boolean): Promise<BrokerRestartOutcome> {
  try {
    const res = await requestRestartBroker(daemonBaseUrl, { force });
    return { kind: 'restarted', message: RUNTIME_SUPERVISOR_COPY.brokerRestartSuccess(res.brokerPid) };
  } catch (err) {
    if (!force && err instanceof BrokerRestartConflictError) return { kind: 'conflict', activeSessions: err.activeSessions };
    if (err instanceof DaemonApiError || !isDesktop) throw err;
    return runDesktopBrokerRestartFallback(force, err);
  }
}

function useDaemonRestartControl(
  daemonBaseUrl: string,
  health: DaemonHealthSnapshot | null,
  isDesktop: boolean,
  onFeedback: (msg: string | null) => void,
  onError: (msg: string | null) => void,
) {
  const [daemonBusy, setDaemonBusy] = useState(false);

  const handleRestartDaemon = async (): Promise<void> => {
    setDaemonBusy(true);
    onError(null);
    onFeedback(null);
    try {
      const msg = await executeDaemonRestartFlow(daemonBaseUrl, health, isDesktop);
      await daemonStore.bootstrap();
      onFeedback(msg);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDaemonBusy(false);
    }
  };

  return { daemonBusy, handleRestartDaemon };
}

function useBrokerRestartControl(
  daemonBaseUrl: string,
  health: DaemonHealthSnapshot | null,
  isDesktop: boolean,
  onFeedback: (msg: string | null) => void,
  onError: (msg: string | null) => void,
) {
  const [brokerBusy, setBrokerBusy] = useState(false);
  const [confirmState, setConfirmState] = useState<{ open: boolean; activeSessions: number }>({ open: false, activeSessions: 0 });

  const executeBrokerRestart = async (force: boolean): Promise<void> => {
    setBrokerBusy(true);
    onError(null);
    onFeedback(null);
    try {
      const outcome = await executeBrokerRestartFlow(daemonBaseUrl, force, isDesktop);
      if (outcome.kind === 'conflict') { setConfirmState({ open: true, activeSessions: outcome.activeSessions }); return; }
      setConfirmState({ open: false, activeSessions: 0 });
      await daemonStore.bootstrap();
      onFeedback(outcome.message);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrokerBusy(false);
    }
  };

  const handleRestartBrokerClick = (): void => {
    onError(null);
    onFeedback(null);
    if (shouldConfirmBrokerRestart(health?.activeSessions)) {
      setConfirmState({ open: true, activeSessions: health?.activeSessions ?? 1 });
      return;
    }
    void executeBrokerRestart(false);
  };

  return { brokerBusy, confirmState, closeConfirm: () => setConfirmState({ open: false, activeSessions: 0 }), executeBrokerRestart, handleRestartBrokerClick };
}

function useIdleReleaseToggle(idleRelease: IdleReleaseSettings, onFeedback: (msg: string | null) => void, onError: (msg: string | null) => void) {
  const lastEnabledRef = useRef<IdleReleaseSettings | null>(isIdleReleaseEnabled(idleRelease) ? idleRelease : null);
  useEffect(() => {
    if (isIdleReleaseEnabled(idleRelease)) lastEnabledRef.current = idleRelease;
  }, [idleRelease]);

  const persist = async (patch: Partial<IdleReleaseSettings>): Promise<void> => {
    onError(null);
    onFeedback(null);
    try {
      await daemonStore.saveSettings({ idleRelease: patch });
    } catch (err) {
      onError(err instanceof Error ? err.message : '保存空闲释放策略失败。');
    }
  };

  const toggleMaster = (nextEnabled: boolean): void => {
    void persist(buildToggledIdleReleasePolicy(idleRelease, lastEnabledRef.current, nextEnabled));
  };

  return { enabled: isIdleReleaseEnabled(idleRelease), persist, toggleMaster };
}

function DaemonHeader({ connectionStatus, daemonBaseUrl, health }: { readonly connectionStatus: ConnectionStatus; readonly daemonBaseUrl: string; readonly health: DaemonHealthSnapshot | null }) {
  const pill = resolveDaemonConnectionPill(connectionStatus);
  return (
    <header className="mbot-daemon-header">
      <h2 className="mbot-daemon-header__title">守护进程</h2>
      <div className="mbot-daemon-pills" aria-label="守护进程运行摘要">
        <span className={`mbot-daemon-pill mbot-daemon-pill--${pill.tone}`} data-testid="daemon-status-pill">
          <span className={`mbot-daemon-pill__dot${pill.pulse ? ' mbot-thinking-pulse' : ''}`} aria-hidden="true" />
          <span>{pill.label}</span>
        </span>
        <span className="mbot-daemon-pill mbot-daemon-pill--mono" data-testid="daemon-endpoint-pill">{formatDaemonEndpoint(daemonBaseUrl, health)}</span>
        <span className="mbot-daemon-pill mbot-daemon-pill--mono" data-testid="daemon-version-pill">{formatDaemonVersion(health)}</span>
      </div>
    </header>
  );
}

function DaemonRow({ title, subtitle, subtitleMono = false, children }: { readonly title: string; readonly subtitle: string; readonly subtitleMono?: boolean; readonly children: ReactNode }) {
  return (
    <div className="mbot-daemon-row">
      <div className="mbot-daemon-row__main">
        <div className="mbot-daemon-row__title">{title}</div>
        <div className={`mbot-daemon-row__sub${subtitleMono ? ' mbot-daemon-mono' : ''}`}>{subtitle}</div>
      </div>
      <div className="mbot-daemon-row__right">{children}</div>
    </div>
  );
}

function DaemonAdvancedUrlPanel({
  daemonBaseUrl,
  open,
  health,
  configuredPort,
}: {
  readonly daemonBaseUrl: string;
  readonly open: boolean;
  readonly health: DaemonHealthSnapshot | null;
  readonly configuredPort?: number | null;
}) {
  const form = useDaemonUrlForm(daemonBaseUrl, open);
  if (!open) return null;
  const exampleUrl = formatDaemonExampleUrl(health, configuredPort);
  return (
    <form className="mbot-daemon-advanced" onSubmit={(e) => void form.applyUrl(e)} data-testid="daemon-advanced-panel">
      <div className="mbot-daemon-advanced__row">
        <Input size="sm" value={form.urlInput} onChange={(e) => form.setUrlInput(e.target.value)} placeholder={`例如 ${exampleUrl}（留空使用同源 /api 代理）`} aria-label="自定义 Daemon URL" />
        <Button type="submit" variant="cta" size="sm" loading={form.submitting}>保存并连接</Button>
      </div>
      {form.formError ? <div className="mbot-daemon-inline-error" role="alert">{form.formError}</div> : null}
      {form.savedOk ? <div className="mbot-daemon-inline-ok" role="status">连接状态已更新</div> : null}
    </form>
  );
}

interface DaemonPrimaryGroupProps {
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly isDesktop: boolean;
  readonly isRemote: boolean;
  readonly keepDaemonAlive: boolean;
  readonly toggleBusy: boolean;
  readonly reconnecting: boolean;
  readonly logPath: string;
  readonly copiedPath: boolean;
  readonly onReconnectNow: () => void;
  readonly onToggleKeepDaemon: (next: boolean) => void;
  readonly onCopyLogPath: () => void;
  readonly onOpenStatusDialog: () => void;
}

function DaemonLifecycleToggleOrNotice(props: {
  readonly isRemote: boolean;
  readonly isDesktop: boolean;
  readonly keepDaemonAlive: boolean;
  readonly toggleBusy: boolean;
  readonly onToggleKeepDaemon: (next: boolean) => void;
}) {
  if (props.isRemote) {
    return (
      <div className="mbot-daemon-row" data-testid="remote-daemon-lifecycle-notice">
        <div className="mbot-daemon-row__main">
          <div className="mbot-daemon-row__title">远程服务独立常驻</div>
          <div className="mbot-daemon-row__sub">当前已连接远程服务器：服务端独立常驻运行，关闭本机 App 不会停止远端服务</div>
        </div>
      </div>
    );
  }
  return (
    <DaemonRow title="退出后保持 Daemon 运行" subtitle="退出 MBot 后 Daemon 会继续运行">
      <Switch data-testid="toggle-keep-daemon-alive" checked={props.keepDaemonAlive} disabled={!props.isDesktop || props.toggleBusy} ariaLabel="退出后保持 Daemon 运行" onCheckedChange={props.onToggleKeepDaemon} />
    </DaemonRow>
  );
}

function DaemonPrimaryGroup(props: DaemonPrimaryGroupProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess?.listenPort);
  const daemonMeta = resolveDaemonRuntimeState(props.connectionStatus, props.health);
  const statusSubtitle = props.isRemote ? '这里显示当前连接的远程服务器 Daemon 状态' : '这里显示当前连接的内置桌面 Daemon 状态';

  return (
    <section className="mbot-daemon-group" aria-label="Daemon">
      <div className="mbot-daemon-group__head">
        <h3 className="mbot-daemon-group__title">Daemon</h3>
        <button type="button" className="mbot-daemon-link-btn" aria-expanded={advancedOpen} data-testid="daemon-advanced-toggle" onClick={() => setAdvancedOpen((v) => !v)}>
          <span>高级设置</span><ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </div>
      <DaemonAdvancedUrlPanel daemonBaseUrl={props.daemonBaseUrl} open={advancedOpen} health={props.health} configuredPort={configuredPort} />
      <div className="mbot-daemon-list">
        <DaemonRow title="状态" subtitle={statusSubtitle}>
          <div className="mbot-daemon-metric-stack">
            <span className={`mbot-daemon-state${daemonMeta.isRunning ? ' mbot-daemon-state--ok' : ' mbot-daemon-state--off'}`}>{daemonMeta.stateText}</span>
            <span className="mbot-daemon-meta mbot-daemon-mono">PID {daemonMeta.pidText}</span>
          </div>
          <Button type="button" variant={daemonMeta.isRunning ? 'ghost' : 'secondary'} size="sm" data-testid="daemon-reconnect-btn" loading={props.reconnecting} onClick={props.onReconnectNow}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>{daemonMeta.isRunning ? '重新连接' : '立即重连'}</span>
          </Button>
        </DaemonRow>
        <DaemonLifecycleToggleOrNotice isRemote={props.isRemote} isDesktop={props.isDesktop} keepDaemonAlive={props.keepDaemonAlive} toggleBusy={props.toggleBusy} onToggleKeepDaemon={props.onToggleKeepDaemon} />
        <DaemonRow title="日志文件" subtitle={props.logPath} subtitleMono>
          <Button type="button" variant="secondary" size="sm" data-testid="copy-log-path-btn" onClick={props.onCopyLogPath}>
            {props.copiedPath ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}<span>{props.copiedPath ? '已复制' : '复制路径'}</span>
          </Button>
          {!props.isRemote ? (
            <Button type="button" variant="secondary" size="sm" data-testid="open-log-btn" onClick={() => openFileViewer({ filePath: props.logPath })}>
              <ExternalLink size={13} aria-hidden="true" /><span>打开日志</span>
            </Button>
          ) : null}
        </DaemonRow>
        <DaemonRow title="完整状态" subtitle="查看 Daemon、Broker 与活跃会话的实时诊断快照">
          <Button type="button" variant="secondary" size="sm" data-testid="view-full-status-btn" onClick={props.onOpenStatusDialog}>查看状态</Button>
        </DaemonRow>
      </div>
    </section>
  );
}

function AgentRuntimeGroup(props: {
  readonly health: DaemonHealthSnapshot | null;
  readonly isDesktop: boolean;
  readonly isRemote: boolean;
  readonly keepBrokerAlive: boolean;
  readonly toggleBusy: boolean;
  readonly idleRelease: IdleReleaseSettings;
  readonly idleEnabled: boolean;
  readonly settingsSaving: boolean;
  readonly onToggleKeepBroker: (next: boolean) => void;
  readonly onEditIdle: () => void;
  readonly onToggleIdle: (next: boolean) => void;
}) {
  const brokerMeta = resolveBrokerRuntimeState(props.health);
  return (
    <section className="mbot-daemon-group" aria-label="代理运行时">
      <div className="mbot-daemon-group__head"><h3 className="mbot-daemon-group__title">代理运行时</h3></div>
      <div className="mbot-daemon-list">
        <DaemonRow title="Harness 守护 (Broker)" subtitle="独立托管全部 Agent 会话，Daemon 重启时不中断">
          <div className="mbot-daemon-metric-stack">
            <span className={`mbot-daemon-state${brokerMeta.stateText === 'running' ? ' mbot-daemon-state--ok' : ''}`}>{brokerMeta.stateText}</span>
            <span className="mbot-daemon-meta mbot-daemon-mono">PID {brokerMeta.pidText} · {brokerMeta.sessionsText}</span>
          </div>
        </DaemonRow>
        {!props.isRemote ? (
          <DaemonRow title="退出后保持 Harness 守护运行" subtitle="退出 MBot 后 Harness 守护 (Broker) 与活跃 Agent 会话会继续运行">
            <Switch data-testid="toggle-keep-broker-alive" checked={props.keepBrokerAlive} disabled={!props.isDesktop || props.toggleBusy} ariaLabel="退出后保持 Harness 守护运行" onCheckedChange={props.onToggleKeepBroker} />
          </DaemonRow>
        ) : null}
        <DaemonRow title="释放空闲 Agent" subtitle={formatIdleReleaseSummary(props.idleRelease)}>
          <Button type="button" variant="secondary" size="sm" data-testid="edit-idle-release-btn" onClick={props.onEditIdle}>编辑</Button>
          <Switch checked={props.idleEnabled} disabled={props.settingsSaving} ariaLabel="释放空闲 Agent" onCheckedChange={props.onToggleIdle} />
        </DaemonRow>
      </div>
    </section>
  );
}

function DangerZoneGroup(props: { readonly daemonBusy: boolean; readonly brokerBusy: boolean; readonly onRestartDaemon: () => void; readonly onRestartBroker: () => void }) {
  return (
    <section className="mbot-daemon-group" aria-label="危险区域">
      <div className="mbot-daemon-group__head"><h3 className="mbot-daemon-group__title mbot-daemon-group__title--danger">危险区域</h3></div>
      <div className="mbot-daemon-list mbot-daemon-list--danger">
        <DaemonRow title="重启 Daemon" subtitle="重启 Daemon 进程，应用会自动重新连接且保留活跃会话">
          <Button type="button" variant="secondary" size="sm" data-testid="restart-daemon-btn" loading={props.daemonBusy} disabled={props.brokerBusy} onClick={props.onRestartDaemon}>重启</Button>
        </DaemonRow>
        <DaemonRow title="重启 Harness 守护" subtitle="重启底层守护进程的同时关闭所有活跃 Agent 会话">
          <Button type="button" variant="danger" size="sm" data-testid="restart-broker-btn" loading={props.brokerBusy} disabled={props.daemonBusy} onClick={props.onRestartBroker}>重启并关闭会话</Button>
        </DaemonRow>
      </div>
    </section>
  );
}

function ConnectedDaemonFullStatusDialog(props: {
  readonly onClose: () => void;
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
}) {
  const latestSeq = useDaemonStore((s) => s.latestSeq);
  return (
    <DaemonFullStatusDialog
      open
      onClose={props.onClose}
      connectionStatus={props.connectionStatus}
      daemonBaseUrl={props.daemonBaseUrl}
      health={props.health}
      latestSeq={latestSeq}
      partnerCount={props.partnerCount}
      idleRelease={props.idleRelease}
    />
  );
}

function DaemonModalsHost(props: {
  readonly statusDialogOpen: boolean;
  readonly idleDialogOpen: boolean;
  readonly onCloseStatus: () => void;
  readonly onCloseIdle: () => void;
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
  readonly settingsSaving: boolean;
  readonly onUpdateIdle: (patch: Partial<IdleReleaseSettings>) => void;
  readonly confirmOpen: boolean;
  readonly confirmActiveSessions: number;
  readonly brokerBusy: boolean;
  readonly onCancelConfirm: () => void;
  readonly onConfirmBroker: () => void;
}) {
  return (
    <>
      {props.statusDialogOpen ? (
        <ConnectedDaemonFullStatusDialog
          onClose={props.onCloseStatus}
          connectionStatus={props.connectionStatus}
          daemonBaseUrl={props.daemonBaseUrl}
          health={props.health}
          partnerCount={props.partnerCount}
          idleRelease={props.idleRelease}
        />
      ) : null}
      <IdleReleaseEditDialog open={props.idleDialogOpen} onClose={props.onCloseIdle} idleRelease={props.idleRelease} disabled={props.settingsSaving} onUpdate={props.onUpdateIdle} />
      <DaemonBrokerRestartDialog open={props.confirmOpen} activeSessions={props.confirmActiveSessions} busy={props.brokerBusy} onCancel={props.onCancelConfirm} onConfirm={props.onConfirmBroker} />
    </>
  );
}

function useDaemonSettingsSlices() {
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const health = useDaemonStore((s) => s.health);
  const idleRelease = useDaemonStore((s) => s.settings.idleRelease);
  const settingsSaving = useDaemonStore((s) => s.settingsSaving);
  const lastError = useDaemonStore((s) => s.lastError);
  const partnerCount = useDaemonStore((s) => s.partners.length);
  return { connectionStatus, daemonBaseUrl, health, idleRelease, settingsSaving, lastError, partnerCount };
}

export function DaemonSettingsSection() {
  const s = useDaemonSettingsSlices();
  const isRemoteProfile = useServerProfilesStore(
    (st) => st.activeServerId !== LOCAL_SERVER_ID && st.profiles.some((p) => p.id === st.activeServerId),
  );
  const isRemote = isRemoteProfile || isPureRemoteClient();
  const isDesktop = isTauriDesktopRuntime();
  const [statusDialogOpen, setStatusDialogOpen] = useState(false);
  const [idleDialogOpen, setIdleDialogOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const desktopToggles = useDaemonDesktopToggles(isDesktop, setFeedback, setErrorMsg);
  const daemonCtrl = useDaemonRestartControl(s.daemonBaseUrl, s.health, isDesktop, setFeedback, setErrorMsg);
  const brokerCtrl = useBrokerRestartControl(s.daemonBaseUrl, s.health, isDesktop, setFeedback, setErrorMsg);
  const idleCtrl = useIdleReleaseToggle(s.idleRelease, setFeedback, setErrorMsg);
  const logPath = resolveDaemonLogPath(s.health);
  const inlineError = errorMsg ?? s.lastError;

  const handleReconnectNow = async (): Promise<void> => {
    setReconnecting(true);
    setErrorMsg(null);
    setFeedback(null);
    try { await daemonStore.reconnectNow(); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setReconnecting(false); }
  };

  const handleCopyLogPath = async (): Promise<void> => {
    if (!(await copyTextToClipboard(logPath))) { setErrorMsg('无法写入剪贴板，请手动复制日志路径。'); return; }
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1800);
  };

  return (
    <div className="mbot-daemon-page" data-testid="daemon-settings-section">
      <DaemonHostBanner isRemote={isRemote} daemonBaseUrl={s.daemonBaseUrl} />
      <DaemonHeader connectionStatus={s.connectionStatus} daemonBaseUrl={s.daemonBaseUrl} health={s.health} />
      {feedback ? <div className="mbot-daemon-inline-ok" role="status">{feedback}</div> : null}
      {inlineError ? <div className="mbot-daemon-inline-error" role="alert">{inlineError}</div> : null}
      <DaemonPrimaryGroup connectionStatus={s.connectionStatus} daemonBaseUrl={s.daemonBaseUrl} health={s.health} isDesktop={isDesktop} isRemote={isRemote} keepDaemonAlive={desktopToggles.keepDaemonAlive} toggleBusy={desktopToggles.toggleBusy} reconnecting={reconnecting} logPath={logPath} copiedPath={copiedPath} onReconnectNow={() => void handleReconnectNow()} onToggleKeepDaemon={(next) => void desktopToggles.handleToggleKeepDaemon(next)} onCopyLogPath={() => void handleCopyLogPath()} onOpenStatusDialog={() => setStatusDialogOpen(true)} />
      <AgentRuntimeGroup health={s.health} isDesktop={isDesktop} isRemote={isRemote} keepBrokerAlive={desktopToggles.keepBrokerAlive} toggleBusy={desktopToggles.toggleBusy} idleRelease={s.idleRelease} idleEnabled={idleCtrl.enabled} settingsSaving={s.settingsSaving} onToggleKeepBroker={(next) => void desktopToggles.handleToggleKeepBroker(next)} onEditIdle={() => setIdleDialogOpen(true)} onToggleIdle={idleCtrl.toggleMaster} />
      <ServerUpdateSection daemonBaseUrl={s.daemonBaseUrl} daemonPid={s.health?.daemonPid ?? null} />
      <DangerZoneGroup daemonBusy={daemonCtrl.daemonBusy} brokerBusy={brokerCtrl.brokerBusy} onRestartDaemon={() => void daemonCtrl.handleRestartDaemon()} onRestartBroker={brokerCtrl.handleRestartBrokerClick} />
      <DaemonModalsHost statusDialogOpen={statusDialogOpen} idleDialogOpen={idleDialogOpen} onCloseStatus={() => setStatusDialogOpen(false)} onCloseIdle={() => setIdleDialogOpen(false)} connectionStatus={s.connectionStatus} daemonBaseUrl={s.daemonBaseUrl} health={s.health} partnerCount={s.partnerCount} idleRelease={s.idleRelease} settingsSaving={s.settingsSaving} onUpdateIdle={(patch) => void idleCtrl.persist(patch)} confirmOpen={brokerCtrl.confirmState.open} confirmActiveSessions={brokerCtrl.confirmState.activeSessions} brokerBusy={brokerCtrl.brokerBusy} onCancelConfirm={brokerCtrl.closeConfirm} onConfirmBroker={() => void brokerCtrl.executeBrokerRestart(true)} />
    </div>
  );
}
