/**
 * Purpose: Startup Desktop custom port and remote-connection synchronization helper for Tauri Desktop/Mobile runtime.
 * Context: Aligns daemonBaseUrl with Tauri desktop-config.json and routes unconfigured mobile runtimes directly to remote server setup.
 * Exports/Usage: Export isLoopbackDaemonUrl, resolveDesktopSyncedDaemonUrl, installDesktopNotchNavigateListener, and bootstrapWithDesktopPortSync.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ./desktopNotchRecentSync.ts, ../store/daemonStore.ts, ../store/serverProfilesStore.ts.
 */
import { daemonStore } from '../store/daemonStore.ts';
import { serverProfilesStore, syncActiveRemoteProfileByUrl } from '../store/serverProfilesStore.ts';
import {
  getDesktopStatus, isMobilePlatformName, isTauriDesktopRuntime, isTauriMobileRuntime, listenDesktopEvent,
  type DesktopStatusSnapshot, type DesktopWindowLike,
} from './desktopBridge.ts';
import { installDesktopDockBadgeSync } from './desktopDockBadgeSync.ts';
import { installDesktopNotchRecentSync } from './desktopNotchRecentSync.ts';
import { installDesktopNotificationActivation } from './desktopNotificationActivation.ts';

export interface DesktopNotchNavigatePayload { readonly conversationId?: string | null; readonly threadId?: string | null; }
export interface DesktopNotchNavigateDeps { navigateConversation?: (conversationId: string, threadId: string | null) => Promise<void> | void; }

const installedNotchWindows = new WeakSet<object>();
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isLoopbackDaemonUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(trimmed).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveRemoteSyncedUrl(currentBaseUrl: string, remoteServerUrl?: string | null): string | null {
  const remoteTarget = normalizeOrigin(remoteServerUrl ?? '');
  if (!remoteTarget) return null;
  return normalizeOrigin(currentBaseUrl) === remoteTarget ? null : remoteTarget;
}

export function resolveDesktopSyncedDaemonUrl(
  currentBaseUrl: string,
  status: (Pick<DesktopStatusSnapshot, 'daemonUrl' | 'connectionMode' | 'remoteServerUrl'> & Partial<Pick<DesktopStatusSnapshot, 'platform'>>) | null | undefined,
): string | null {
  const isMobile = isMobilePlatformName(status?.platform);
  if (status?.connectionMode === 'remote' || isMobile) {
    const remote = resolveRemoteSyncedUrl(currentBaseUrl, status?.remoteServerUrl);
    if (remote || isMobile) return remote;
  }
  const target = normalizeOrigin(status?.daemonUrl ?? '');
  if (!target) return null;
  const current = normalizeOrigin(currentBaseUrl);
  return current === target || (current.length > 0 && !isLoopbackDaemonUrl(current)) ? null : target;
}

function syncRemoteProfileFromDesktopStatus(status: DesktopStatusSnapshot | null | undefined, syncFn: (url: string, name?: string) => unknown): void {
  if (status?.connectionMode !== 'remote') return;
  const url = normalizeOrigin(status.remoteServerUrl ?? '');
  if (url) syncFn(url, status.remoteServerName ?? undefined);
}

function resolveTargetWindow(win?: DesktopWindowLike | null): DesktopWindowLike | null {
  if (win !== undefined) return win;
  return typeof globalThis.window === 'object' && globalThis.window !== null ? (globalThis.window as DesktopWindowLike) : null;
}

async function navigateToNotchConversation(conversationId: string, threadId: string | null): Promise<void> {
  if (daemonStore.getState().activeNav !== 'chat') daemonStore.setActiveNav('chat');
  await daemonStore.selectConversation(conversationId);
  if (threadId) await daemonStore.openThread(conversationId, threadId);
}

function parseNotchNavigatePayload(payload: DesktopNotchNavigatePayload | null | undefined): { conversationId: string; threadId: string | null } | null {
  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!conversationId) return null;
  const rawThread = typeof payload?.threadId === 'string' ? payload.threadId.trim() : '';
  return { conversationId, threadId: rawThread.length > 0 ? rawThread : null };
}

export async function installDesktopNotchNavigateListener(win?: DesktopWindowLike | null, deps?: DesktopNotchNavigateDeps): Promise<(() => void) | null> {
  const target = resolveTargetWindow(win);
  if (!target || !isTauriDesktopRuntime(target) || isTauriMobileRuntime(target) || installedNotchWindows.has(target)) return null;
  installedNotchWindows.add(target);
  const navigate = deps?.navigateConversation ?? navigateToNotchConversation;
  const unlisten = await listenDesktopEvent<DesktopNotchNavigatePayload>('mbot:notch-navigate', (payload) => {
    const parsed = parseNotchNavigatePayload(payload);
    if (parsed) void navigate(parsed.conversationId, parsed.threadId);
  }, target);
  if (!unlisten) { installedNotchWindows.delete(target); return null; }
  return () => { installedNotchWindows.delete(target); unlisten(); };
}

type DesktopPortSyncDeps = {
  win?: DesktopWindowLike | null;
  fetchDesktopStatus?: () => Promise<DesktopStatusSnapshot | null>;
  getCurrentBaseUrl?: () => string;
  setDaemonBaseUrl?: (url: string) => Promise<void>;
  bootstrap?: () => Promise<void>;
  syncRemoteProfile?: (url: string, name?: string) => unknown;
  hasActiveRemoteProfile?: () => boolean;
  openRemoteSettings?: () => void;
  installNotchListener?: ((win?: DesktopWindowLike | null) => Promise<unknown> | unknown) | false;
  installNotchRecentSync?: ((win?: DesktopWindowLike | null) => unknown) | false;
  installDockBadgeSync?: ((win?: DesktopWindowLike | null) => unknown) | false;
  installNotificationActivation?: ((win?: DesktopWindowLike | null) => Promise<unknown> | unknown) | false;
};

function installDesktopSyncHooks(deps?: DesktopPortSyncDeps): void {
  if (deps?.installNotchListener !== false) void (deps?.installNotchListener ?? installDesktopNotchNavigateListener)(deps?.win);
  if (deps?.installNotchRecentSync !== false) (deps?.installNotchRecentSync ?? installDesktopNotchRecentSync)(deps?.win);
  if (deps?.installDockBadgeSync !== false) (deps?.installDockBadgeSync ?? installDesktopDockBadgeSync)(deps?.win);
  if (deps?.installNotificationActivation !== false) void (deps?.installNotificationActivation ?? installDesktopNotificationActivation)(deps?.win);
}

function shouldRouteMobileToRemoteSetup(
  currentBaseUrl: string,
  status: DesktopStatusSnapshot | null | undefined,
  deps?: DesktopPortSyncDeps,
): boolean {
  if (normalizeOrigin(status?.remoteServerUrl ?? '').length > 0) return false;
  const hasRemoteProfile = deps?.hasActiveRemoteProfile ?? (() => serverProfilesStore.isRemoteActive());
  if (hasRemoteProfile() && !isLoopbackDaemonUrl(currentBaseUrl)) return false;
  return isLoopbackDaemonUrl(currentBaseUrl);
}

function resolvePortSyncDeps(deps?: DesktopPortSyncDeps) {
  return {
    runBootstrap: deps?.bootstrap ?? (() => daemonStore.bootstrap()),
    fetchStatus: deps?.fetchDesktopStatus ?? (() => getDesktopStatus(deps?.win)),
    syncRemoteProfile: deps?.syncRemoteProfile ?? syncActiveRemoteProfileByUrl,
    readBaseUrl: deps?.getCurrentBaseUrl ?? (() => daemonStore.getState().daemonBaseUrl),
    applyBaseUrl: deps?.setDaemonBaseUrl ?? ((u: string) => daemonStore.setDaemonBaseUrl(u)),
    openRemoteSettings: deps?.openRemoteSettings ?? (() => daemonStore.openSettings('remote')),
  };
}

export async function bootstrapWithDesktopPortSync(deps?: DesktopPortSyncDeps): Promise<boolean> {
  const resolved = resolvePortSyncDeps(deps);
  if (!isTauriDesktopRuntime(deps?.win)) {
    await resolved.runBootstrap();
    return false;
  }
  const status = await resolved.fetchStatus();
  const isMobile = isTauriMobileRuntime(deps?.win, status);
  if (!isMobile) installDesktopSyncHooks(deps);
  syncRemoteProfileFromDesktopStatus(status, resolved.syncRemoteProfile);
  const currentBaseUrl = resolved.readBaseUrl();
  const nextUrl = resolveDesktopSyncedDaemonUrl(currentBaseUrl, status);
  if (nextUrl) {
    await resolved.applyBaseUrl(nextUrl);
    return true;
  }
  if (isMobile && shouldRouteMobileToRemoteSetup(currentBaseUrl, status, deps)) {
    resolved.openRemoteSettings();
    return false;
  }
  await resolved.runBootstrap();
  return false;
}
