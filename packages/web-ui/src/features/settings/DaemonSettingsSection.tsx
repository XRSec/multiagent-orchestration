/**
 * Purpose: Dedicated Paseo-style Daemon & Runtime settings page replacing nested diagnostics boxes.
 * Context: Houses header status pills, 3 flat hairline-grouped sections (Daemon, Agent Runtime, Danger Zone), log copy/open, and runtime modals.
 * Exports/Usage: Export DaemonSettingsSection from './DaemonSettingsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/runtimeControlClient.ts, ../../store/daemonStore.ts, ../file-viewer/fileViewerStore.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Check, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { DaemonApiError } from '../../api/daemonClient.ts';
import {
  BrokerRestartConflictError,
  requestRestartBroker,
  requestRestartDaemon,
  waitForDaemonHealthRecovery,
} from '../../api/runtimeControlClient.ts';
import { Button, Input, Switch } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore } from '../../store/serverProfilesStore.ts';
import type { ConnectionStatus, DaemonHealthSnapshot, IdleReleaseSettings } from '../../types/index.ts';
import { isPureRemoteClient } from '../../utils/clientCapabilities.ts';
import {
  isTauriDesktopRuntime,
  restartDaemon,
  restartDesktopBroker,
} from '../../utils/desktopBridge.ts';
import { openFileViewer } from '../file-viewer/fileViewerStore.ts';
import { useDaemonUrlForm } from '../sidebar/DaemonBrokerDiagnosticsPanel.tsx';
import { RUNTIME_SUPERVISOR_COPY, shouldConfirmBrokerRestart } from '../sidebar/runtimeProcessControlModel.ts';
import { DaemonHostBanner } from './DaemonHostBanner.tsx';
import {
  AgentRuntimeGroup,
  DaemonHeader,
  DaemonModalsHost,
  DaemonRow,
  DangerZoneGroup,
} from './DaemonSettingsCards.tsx';
import { copyTextToClipboard } from './DaemonSettingsDialogs.tsx';
import {
  buildToggledIdleReleasePolicy,
  formatDaemonExampleUrl,
  isIdleReleaseEnabled,
  resolveDaemonLogPath,
  resolveDaemonRuntimeState,
} from './daemonSettingsModel.ts';
import { ServerUpdateSection } from './ServerUpdateSection.tsx';
import { useDaemonDesktopToggles } from './useDaemonDesktopToggles.ts';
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
  if (!desktopRes.restarted) throw new Error(desktopRes.message || i18n.t('settings:daemon.danger.restartBrokerFallbackErr'));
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
      onError(err instanceof Error ? err.message : i18n.t('settings:daemon.runtime.saveIdleError'));
    }
  };

  const toggleMaster = (nextEnabled: boolean): void => {
    void persist(buildToggledIdleReleasePolicy(idleRelease, lastEnabledRef.current, nextEnabled));
  };

  return { enabled: isIdleReleaseEnabled(idleRelease), persist, toggleMaster };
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
  const { t } = useTranslation('settings');
  const form = useDaemonUrlForm(daemonBaseUrl, open);
  if (!open) return null;
  const exampleUrl = formatDaemonExampleUrl(health, configuredPort);
  return (
    <form className="mbot-daemon-advanced" onSubmit={(e) => void form.applyUrl(e)} data-testid="daemon-advanced-panel">
      <div className="mbot-daemon-advanced__row">
        <Input size="sm" value={form.urlInput} onChange={(e) => form.setUrlInput(e.target.value)} placeholder={t('daemon.primary.urlPlaceholder', { exampleUrl })} aria-label={t('daemon.primary.urlAria')} />
        <Button type="submit" variant="cta" size="sm" loading={form.submitting}>{t('daemon.primary.saveConnectBtn')}</Button>
      </div>
      {form.formError ? <div className="mbot-daemon-inline-error" role="alert">{form.formError}</div> : null}
      {form.savedOk ? <div className="mbot-daemon-inline-ok" role="status">{t('daemon.primary.savedOk')}</div> : null}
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
  const { t } = useTranslation('settings');
  if (props.isRemote) {
    return (
      <div className="mbot-daemon-row" data-testid="remote-daemon-lifecycle-notice">
        <div className="mbot-daemon-row__main">
          <div className="mbot-daemon-row__title">{t('daemon.primary.remotePersistTitle')}</div>
          <div className="mbot-daemon-row__sub">{t('daemon.primary.remotePersistSub')}</div>
        </div>
      </div>
    );
  }
  return (
    <DaemonRow title={t('daemon.primary.keepAliveTitle')} subtitle={t('daemon.primary.keepAliveSub')}>
      <Switch data-testid="toggle-keep-daemon-alive" checked={props.keepDaemonAlive} disabled={!props.isDesktop || props.toggleBusy} ariaLabel={t('daemon.primary.keepAliveTitle')} onCheckedChange={props.onToggleKeepDaemon} />
    </DaemonRow>
  );
}

function DaemonPrimaryGroup(props: DaemonPrimaryGroupProps) {
  const { t } = useTranslation('settings');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess?.listenPort);
  const daemonMeta = resolveDaemonRuntimeState(props.connectionStatus, props.health);
  const statusSubtitle = props.isRemote ? t('daemon.primary.statusRemoteSub') : t('daemon.primary.statusLocalSub');

  return (
    <section className="mbot-daemon-group" aria-label={t('daemon.primary.groupTitle')}>
      <div className="mbot-daemon-group__head">
        <h3 className="mbot-daemon-group__title">{t('daemon.primary.groupTitle')}</h3>
        <button type="button" className="mbot-daemon-link-btn" aria-expanded={advancedOpen} data-testid="daemon-advanced-toggle" onClick={() => setAdvancedOpen((v) => !v)}>
          <span>{t('daemon.primary.advancedToggle')}</span><ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </div>
      <DaemonAdvancedUrlPanel daemonBaseUrl={props.daemonBaseUrl} open={advancedOpen} health={props.health} configuredPort={configuredPort} />
      <div className="mbot-daemon-list">
        <DaemonRow title={t('daemon.primary.statusTitle')} subtitle={statusSubtitle}>
          <div className="mbot-daemon-metric-stack">
            <span className={`mbot-daemon-state${daemonMeta.isRunning ? ' mbot-daemon-state--ok' : ' mbot-daemon-state--off'}`}>{daemonMeta.stateText}</span>
            <span className="mbot-daemon-meta mbot-daemon-mono">PID {daemonMeta.pidText}</span>
          </div>
          <Button type="button" variant={daemonMeta.isRunning ? 'ghost' : 'secondary'} size="sm" data-testid="daemon-reconnect-btn" loading={props.reconnecting} onClick={props.onReconnectNow}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>{daemonMeta.isRunning ? t('daemon.primary.reconnectBtn') : t('daemon.primary.reconnectNowBtn')}</span>
          </Button>
        </DaemonRow>
        <DaemonLifecycleToggleOrNotice isRemote={props.isRemote} isDesktop={props.isDesktop} keepDaemonAlive={props.keepDaemonAlive} toggleBusy={props.toggleBusy} onToggleKeepDaemon={props.onToggleKeepDaemon} />
        <DaemonRow title={t('daemon.primary.logFileTitle')} subtitle={props.logPath} subtitleMono>
          <Button type="button" variant="secondary" size="sm" data-testid="copy-log-path-btn" onClick={props.onCopyLogPath}>
            {props.copiedPath ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}<span>{props.copiedPath ? t('daemon.primary.copiedBtn') : t('daemon.primary.copyPathBtn')}</span>
          </Button>
          {!props.isRemote ? (
            <Button type="button" variant="secondary" size="sm" data-testid="open-log-btn" onClick={() => openFileViewer({ filePath: props.logPath })}>
              <ExternalLink size={13} aria-hidden="true" /><span>{t('daemon.primary.openLogBtn')}</span>
            </Button>
          ) : null}
        </DaemonRow>
        <DaemonRow title={t('daemon.primary.fullStatusTitle')} subtitle={t('daemon.primary.fullStatusSub')}>
          <Button type="button" variant="secondary" size="sm" data-testid="view-full-status-btn" onClick={props.onOpenStatusDialog}>{t('daemon.primary.viewStatusBtn')}</Button>
        </DaemonRow>
      </div>
    </section>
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
    if (!(await copyTextToClipboard(logPath))) { setErrorMsg(i18n.t('settings:daemon.primary.copyLogError')); return; }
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
