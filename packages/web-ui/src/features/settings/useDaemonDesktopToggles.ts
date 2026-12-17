/**
 * Purpose: Desktop runtime lifecycle toggle state & IPC handlers for Daemon & Harness Broker quit-persistence settings.
 * Context: Hydrates and updates keepDaemonAlive and keepBrokerAlive (both default true).
 * Exports/Usage: Import DEFAULT_DAEMON_DESKTOP_TOGGLES, resolveDesktopTogglesFromStatus, useDaemonDesktopToggles.
 * Prerequisites: React 19, ../../utils/desktopBridge.ts.
 */
import { useEffect, useState } from 'react';
import { i18n } from '../../i18n/index.ts';
import {
  getDesktopStatus,
  setKeepBrokerAlive,
  setKeepDaemonAlive,
  type DesktopStatusSnapshot,
} from '../../utils/desktopBridge.ts';

export interface DaemonDesktopTogglesState {
  readonly keepDaemonAlive: boolean;
  readonly keepBrokerAlive: boolean;
}

export const DEFAULT_DAEMON_DESKTOP_TOGGLES: DaemonDesktopTogglesState = {
  keepDaemonAlive: true,
  keepBrokerAlive: true,
};

export type DesktopToggleKey = keyof DaemonDesktopTogglesState;

export function resolveDesktopTogglesFromStatus(
  status: DesktopStatusSnapshot | null | undefined,
  fallback: DaemonDesktopTogglesState = DEFAULT_DAEMON_DESKTOP_TOGGLES,
): DaemonDesktopTogglesState {
  if (!status) return fallback;
  return {
    keepDaemonAlive: typeof status.keepDaemonAlive === 'boolean' ? status.keepDaemonAlive : fallback.keepDaemonAlive,
    keepBrokerAlive: typeof status.keepBrokerAlive === 'boolean' ? status.keepBrokerAlive : fallback.keepBrokerAlive,
  };
}

function resolveToggleFeedback(key: DesktopToggleKey, enabled: boolean): string {
  if (key === 'keepDaemonAlive') {
    return i18n.t(enabled ? 'settings:daemon.desktopToggles.keepDaemonOn' : 'settings:daemon.desktopToggles.keepDaemonOff');
  }
  return i18n.t(enabled ? 'settings:daemon.desktopToggles.keepBrokerOn' : 'settings:daemon.desktopToggles.keepBrokerOff');
}

const TOGGLE_INVOKER: Record<DesktopToggleKey, (enabled: boolean) => Promise<DesktopStatusSnapshot | null>> = {
  keepDaemonAlive: (enabled) => setKeepDaemonAlive(enabled),
  keepBrokerAlive: (enabled) => setKeepBrokerAlive(enabled),
};

export function useDaemonDesktopToggles(
  isDesktop: boolean,
  onFeedback: (msg: string | null) => void,
  onError: (msg: string | null) => void,
) {
  const [toggles, setToggles] = useState<DaemonDesktopTogglesState>(DEFAULT_DAEMON_DESKTOP_TOGGLES);
  const [toggleBusy, setToggleBusy] = useState(false);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void getDesktopStatus().then((status) => {
      if (!cancelled && status) {
        setToggles((prev) => resolveDesktopTogglesFromStatus(status, prev));
      }
    });
    return () => { cancelled = true; };
  }, [isDesktop]);

  const applyToggle = async (key: DesktopToggleKey, next: boolean): Promise<void> => {
    setToggleBusy(true);
    onError(null);
    onFeedback(null);
    const updated = await TOGGLE_INVOKER[key](next);
    setToggleBusy(false);
    if (!updated) {
      onError(i18n.t('settings:daemon.desktopToggles.saveError'));
      return;
    }
    const nextState = resolveDesktopTogglesFromStatus(updated, { ...toggles, [key]: next });
    setToggles(nextState);
    onFeedback(resolveToggleFeedback(key, nextState[key]));
  };

  return {
    keepDaemonAlive: toggles.keepDaemonAlive,
    keepBrokerAlive: toggles.keepBrokerAlive,
    toggleBusy,
    handleToggleKeepDaemon: (next: boolean) => applyToggle('keepDaemonAlive', next),
    handleToggleKeepBroker: (next: boolean) => applyToggle('keepBrokerAlive', next),
  };
}
