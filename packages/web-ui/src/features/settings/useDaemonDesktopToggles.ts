/**
 * Purpose: Desktop runtime lifecycle toggle state & IPC handlers for Daemon & Harness Broker quit-persistence settings.
 * Context: Hydrates and updates keepDaemonAlive and keepBrokerAlive (both default true).
 * Exports/Usage: Import DEFAULT_DAEMON_DESKTOP_TOGGLES, resolveDesktopTogglesFromStatus, useDaemonDesktopToggles.
 * Prerequisites: React 19, ../../utils/desktopBridge.ts.
 */
import { useEffect, useState } from 'react';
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

const TOGGLE_FEEDBACK: Record<DesktopToggleKey, readonly [string, string]> = {
  keepDaemonAlive: ['退出 MBot 后将保持 Daemon 继续运行。', '退出 MBot 时将自动停止内置 Daemon。'],
  keepBrokerAlive: ['退出 MBot 后将保持 Harness 守护继续运行。', '退出 MBot 时将自动停止 Harness 守护 (Broker)。'],
};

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
      onError('无法保存桌面端运行策略，请确认 Tauri 进程状态。');
      return;
    }
    const nextState = resolveDesktopTogglesFromStatus(updated, { ...toggles, [key]: next });
    setToggles(nextState);
    const [onMsg, offMsg] = TOGGLE_FEEDBACK[key];
    onFeedback(nextState[key] ? onMsg : offMsg);
  };

  return {
    keepDaemonAlive: toggles.keepDaemonAlive,
    keepBrokerAlive: toggles.keepBrokerAlive,
    toggleBusy,
    handleToggleKeepDaemon: (next: boolean) => applyToggle('keepDaemonAlive', next),
    handleToggleKeepBroker: (next: boolean) => applyToggle('keepBrokerAlive', next),
  };
}
