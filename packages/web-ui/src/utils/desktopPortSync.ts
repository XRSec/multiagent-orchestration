/**
 * Purpose: Startup Desktop custom port and remote-connection synchronization helper for Tauri Desktop runtime.
 * Context: Aligns daemonBaseUrl with Tauri desktop-config.json (either remote server URL when in remote mode or local custom daemonPort).
 * Exports/Usage: Export isLoopbackDaemonUrl, resolveDesktopSyncedDaemonUrl, and bootstrapWithDesktopPortSync.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ../store/daemonStore.ts, ../store/serverProfilesStore.ts.
 */
import { daemonStore } from '../store/daemonStore.ts';
import { syncActiveRemoteProfileByUrl } from '../store/serverProfilesStore.ts';
import {
  getDesktopStatus,
  isTauriDesktopRuntime,
  type DesktopStatusSnapshot,
  type DesktopWindowLike,
} from './desktopBridge.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isLoopbackDaemonUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveDesktopSyncedDaemonUrl(
  currentBaseUrl: string,
  status: Pick<DesktopStatusSnapshot, 'daemonUrl' | 'connectionMode' | 'remoteServerUrl'> | null | undefined,
): string | null {
  if (status?.connectionMode === 'remote') {
    const remoteTarget = normalizeOrigin(status.remoteServerUrl ?? '');
    if (remoteTarget) {
      return normalizeOrigin(currentBaseUrl) === remoteTarget ? null : remoteTarget;
    }
  }
  const target = normalizeOrigin(status?.daemonUrl ?? '');
  if (!target) return null;
  const current = normalizeOrigin(currentBaseUrl);
  if (current === target) return null;
  if (current.length > 0 && !isLoopbackDaemonUrl(current)) return null;
  return target;
}

function syncRemoteProfileFromDesktopStatus(
  status: DesktopStatusSnapshot | null | undefined,
  syncFn: (url: string, name?: string) => unknown,
): void {
  if (status?.connectionMode !== 'remote') return;
  const url = normalizeOrigin(status.remoteServerUrl ?? '');
  if (url) syncFn(url, status.remoteServerName ?? undefined);
}

export async function bootstrapWithDesktopPortSync(deps?: {
  win?: DesktopWindowLike | null;
  fetchDesktopStatus?: () => Promise<DesktopStatusSnapshot | null>;
  getCurrentBaseUrl?: () => string;
  setDaemonBaseUrl?: (url: string) => Promise<void>;
  bootstrap?: () => Promise<void>;
  syncRemoteProfile?: (url: string, name?: string) => unknown;
}): Promise<boolean> {
  const runBootstrap = deps?.bootstrap ?? (() => daemonStore.bootstrap());
  if (!isTauriDesktopRuntime(deps?.win)) {
    await runBootstrap();
    return false;
  }
  const status = await (deps?.fetchDesktopStatus ?? (() => getDesktopStatus(deps?.win)))();
  syncRemoteProfileFromDesktopStatus(status, deps?.syncRemoteProfile ?? syncActiveRemoteProfileByUrl);
  const currentUrl = (deps?.getCurrentBaseUrl ?? (() => daemonStore.getState().daemonBaseUrl))();
  const nextUrl = resolveDesktopSyncedDaemonUrl(currentUrl, status);
  if (nextUrl) {
    await (deps?.setDaemonBaseUrl ?? ((u) => daemonStore.setDaemonBaseUrl(u)))(nextUrl);
    return true;
  }
  await runBootstrap();
  return false;
}
