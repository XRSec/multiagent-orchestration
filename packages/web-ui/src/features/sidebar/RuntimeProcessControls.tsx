/**
 * Purpose: Paseo-style supervisor controls for always-alive Daemon & Harness Broker processes.
 * Context: Mounted inside DaemonBrokerDiagnosticsPanel; works seamlessly in both Tauri Desktop and Web browser modes.
 * Exports/Usage: Export RuntimeProcessControls and RuntimeProcessControlsProps.
 * Prerequisites: React 19, lucide-react, ../../api/runtimeControlClient.ts, ../../utils/desktopBridge.ts, ./runtimeProcessControlModel.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, RotateCw, ServerCog } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { DaemonApiError } from '../../api/daemonClient.ts';
import {
  BrokerRestartConflictError,
  requestRestartBroker,
  requestRestartDaemon,
  waitForDaemonHealthRecovery,
} from '../../api/runtimeControlClient.ts';
import { Badge, Button, Dialog } from '../../components/ui/index.ts';
import type { DaemonHealthSnapshot } from '../../types/index.ts';
import {
  isTauriDesktopRuntime,
  restartDaemon,
  restartDesktopBroker,
} from '../../utils/desktopBridge.ts';
import { RUNTIME_SUPERVISOR_COPY, shouldConfirmBrokerRestart } from './runtimeProcessControlModel.ts';

export interface RuntimeProcessControlsProps {
  daemonBaseUrl: string;
  health: DaemonHealthSnapshot | null;
  onRefreshed?: () => Promise<void> | void;
}

type BrokerRestartOutcome =
  | { readonly kind: 'restarted'; readonly message: string }
  | { readonly kind: 'conflict'; readonly activeSessions: number };

async function performDaemonRestart(
  daemonBaseUrl: string,
  health: DaemonHealthSnapshot | null,
  isDesktop: boolean,
): Promise<string> {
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
  return usedDesktopFallback
    ? RUNTIME_SUPERVISOR_COPY.daemonRestartDesktopAccepted
    : RUNTIME_SUPERVISOR_COPY.daemonRestartPending;
}

async function performDesktopBrokerFallback(
  force: boolean,
  originalErr: unknown,
): Promise<BrokerRestartOutcome> {
  const desktopRes = await restartDesktopBroker(force);
  if (!desktopRes) throw originalErr;
  if (!force && desktopRes.conflict) {
    return { kind: 'conflict', activeSessions: desktopRes.activeSessions };
  }
  if (!desktopRes.restarted) throw new Error(desktopRes.message || i18n.t('sidebar:runtime.restartBrokerFailed'));
  return { kind: 'restarted', message: RUNTIME_SUPERVISOR_COPY.brokerRestartSuccess(desktopRes.brokerPid) };
}

async function performBrokerRestart(
  daemonBaseUrl: string,
  force: boolean,
  isDesktop: boolean,
): Promise<BrokerRestartOutcome> {
  try {
    const res = await requestRestartBroker(daemonBaseUrl, { force });
    return { kind: 'restarted', message: RUNTIME_SUPERVISOR_COPY.brokerRestartSuccess(res.brokerPid) };
  } catch (err) {
    if (!force && err instanceof BrokerRestartConflictError) {
      return { kind: 'conflict', activeSessions: err.activeSessions };
    }
    if (err instanceof DaemonApiError || !isDesktop) throw err;
    return performDesktopBrokerFallback(force, err);
  }
}

function useBrokerRestartAction(
  daemonBaseUrl: string,
  health: DaemonHealthSnapshot | null,
  isDesktop: boolean,
  onRefreshed: (() => Promise<void> | void) | undefined,
  setFeedback: (msg: string | null) => void,
  setErrorMsg: (msg: string | null) => void,
) {
  const [brokerBusy, setBrokerBusy] = useState(false);
  const [confirmState, setConfirmState] = useState<{ open: boolean; activeSessions: number }>({ open: false, activeSessions: 0 });

  const executeBrokerRestart = async (force: boolean): Promise<void> => {
    setBrokerBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const outcome = await performBrokerRestart(daemonBaseUrl, force, isDesktop);
      if (outcome.kind === 'conflict') {
        setConfirmState({ open: true, activeSessions: outcome.activeSessions });
        return;
      }
      setConfirmState({ open: false, activeSessions: 0 });
      await onRefreshed?.();
      setFeedback(outcome.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBrokerBusy(false);
    }
  };

  const handleRestartBrokerClick = (): void => {
    setErrorMsg(null);
    setFeedback(null);
    if (shouldConfirmBrokerRestart(health?.activeSessions)) {
      setConfirmState({ open: true, activeSessions: health?.activeSessions ?? 1 });
      return;
    }
    void executeBrokerRestart(false);
  };

  const closeConfirm = (): void => setConfirmState({ open: false, activeSessions: 0 });
  return { brokerBusy, confirmState, executeBrokerRestart, handleRestartBrokerClick, closeConfirm };
}

function BrokerRestartConfirmDialog(props: {
  open: boolean;
  activeSessions: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useTranslation('sidebar');
  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!props.busy) props.onCancel(); }}
      maxWidth="sm"
      title={RUNTIME_SUPERVISOR_COPY.confirmDialogTitle}
      description={RUNTIME_SUPERVISOR_COPY.formatConfirmDialogDesc(props.activeSessions)}
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
            {RUNTIME_SUPERVISOR_COPY.confirmDialogCancel}
          </Button>
          <Button variant="danger" size="sm" data-testid="confirm-restart-broker-btn" loading={props.busy} onClick={props.onConfirm}>
            {RUNTIME_SUPERVISOR_COPY.confirmDialogConfirm}
          </Button>
        </>
      }
    >
      <p className="mbot-runtime-dialog-note">{RUNTIME_SUPERVISOR_COPY.confirmDialogExtraNote}</p>
    </Dialog>
  );
}

function useDaemonRestartAction(
  daemonBaseUrl: string,
  health: DaemonHealthSnapshot | null,
  isDesktop: boolean,
  onRefreshed: (() => Promise<void> | void) | undefined,
  setFeedback: (msg: string | null) => void,
  setErrorMsg: (msg: string | null) => void,
) {
  const [daemonBusy, setDaemonBusy] = useState(false);

  const handleRestartDaemon = async (): Promise<void> => {
    setDaemonBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const msg = await performDaemonRestart(daemonBaseUrl, health, isDesktop);
      await onRefreshed?.();
      setFeedback(msg);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDaemonBusy(false);
    }
  };

  return { daemonBusy, handleRestartDaemon };
}

export function RuntimeProcessControls({ daemonBaseUrl, health, onRefreshed }: RuntimeProcessControlsProps) {
  useTranslation('sidebar');
  const isDesktop = isTauriDesktopRuntime();
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const daemonCtrl = useDaemonRestartAction(daemonBaseUrl, health, isDesktop, onRefreshed, setFeedback, setErrorMsg);
  const brokerCtrl = useBrokerRestartAction(daemonBaseUrl, health, isDesktop, onRefreshed, setFeedback, setErrorMsg);

  return (
    <div className="mbot-runtime-controls">
      <div className="mbot-runtime-controls__head">
        <span className="mbot-health-section-label">{RUNTIME_SUPERVISOR_COPY.sectionTitle}</span>
        <Badge tone="ok" size="sm">{RUNTIME_SUPERVISOR_COPY.alwaysAliveBadge}</Badge>
      </div>
      <div className="mbot-runtime-banner" role="note">
        <Info size={14} className="mbot-runtime-banner__icon" aria-hidden="true" />
        <span>{RUNTIME_SUPERVISOR_COPY.alwaysAliveBanner}</span>
      </div>
      <div className="mbot-runtime-actions">
        <Button type="button" variant="secondary" size="sm" data-testid="restart-daemon-btn" loading={daemonCtrl.daemonBusy} disabled={brokerCtrl.brokerBusy} onClick={() => void daemonCtrl.handleRestartDaemon()}>
          <RotateCw size={13} aria-hidden="true" />
          <span>{RUNTIME_SUPERVISOR_COPY.restartDaemonBtn}</span>
        </Button>
        <Button type="button" variant="secondary" size="sm" data-testid="restart-broker-btn" loading={brokerCtrl.brokerBusy} disabled={daemonCtrl.daemonBusy} onClick={brokerCtrl.handleRestartBrokerClick}>
          <ServerCog size={13} aria-hidden="true" />
          <span>{RUNTIME_SUPERVISOR_COPY.restartBrokerBtn}</span>
        </Button>
      </div>
      {feedback ? <div className="mbot-runtime-feedback" role="status">{feedback}</div> : null}
      {errorMsg ? <div className="mbot-sidebar-error" role="alert">{errorMsg}</div> : null}
      <BrokerRestartConfirmDialog
        open={brokerCtrl.confirmState.open}
        activeSessions={brokerCtrl.confirmState.activeSessions}
        busy={brokerCtrl.brokerBusy}
        onCancel={brokerCtrl.closeConfirm}
        onConfirm={() => void brokerCtrl.executeBrokerRestart(true)}
      />
    </div>
  );
}
