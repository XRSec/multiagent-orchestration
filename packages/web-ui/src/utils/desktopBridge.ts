/**
 * Purpose: Browser-safe Tauri desktop runtime detection, IPC bridge, default daemon URL resolution, and unfocused native notifications.
 * Context: Allows @multiagent/web-ui to run identically in browsers and inside the Tauri 2 macOS shell with zero @tauri-apps/* deps.
 * Exports/Usage: Export DEFAULT_DESKTOP_DAEMON_URL, runtime detection, IPC wrappers, and SSE envelope notification helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../types/index.ts.
 */
import type { DaemonStreamEnvelope, PermissionTicketRecord, RegisteredPartnerRecord } from '../types/index.ts';

export const DEFAULT_DESKTOP_DAEMON_URL = 'http://127.0.0.1:4310';
const MAX_NOTIFICATION_BODY_LEN = 120;

export type DesktopInvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface DesktopWindowLike {
  __TAURI__?: { core?: { invoke?: DesktopInvokeFn } } | null;
  __TAURI_INTERNALS__?: { invoke?: DesktopInvokeFn } | null;
  location?: { protocol?: string; hostname?: string } | null;
}

export interface DesktopDocumentLike {
  hidden?: boolean;
  hasFocus?: () => boolean;
}

export interface DesktopRuntime {
  win?: DesktopWindowLike | null;
  doc?: DesktopDocumentLike | null;
}

export interface DesktopNotificationPayload {
  title: string;
  body: string;
}

export interface DesktopNotificationContext {
  partners?: readonly Pick<RegisteredPartnerRecord, 'partnerId' | 'name'>[];
}

export type DesktopDaemonStatus = 'running' | 'starting' | 'offline';

export interface DesktopStatusSnapshot {
  readonly daemonUrl: string;
  readonly daemonPort?: number;
  readonly daemonStatus: DesktopDaemonStatus;
  readonly managedByDesktop: boolean;
  readonly keepDaemonAlive: boolean;
  readonly keepBrokerAlive?: boolean;
  readonly workspaceRoot: string | null;
  readonly platform: string;
  readonly connectionMode?: 'local' | 'remote';
  readonly remoteServerUrl?: string | null;
  readonly remoteServerName?: string | null;
}

export interface DesktopBrokerRestartResult {
  readonly restarted: boolean;
  readonly conflict?: boolean;
  readonly code?: string | null;
  readonly activeSessions: number;
  readonly previousPid?: number | null;
  readonly brokerPid?: number | null;
  readonly message?: string | null;
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function resolveWindow(win?: DesktopWindowLike | null): DesktopWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as DesktopWindowLike)
    : undefined;
}

function resolveDocument(doc?: DesktopDocumentLike | null): DesktopDocumentLike | undefined {
  if (doc !== undefined) return doc ?? undefined;
  return typeof globalThis.document === 'object' && globalThis.document !== null
    ? (globalThis.document as DesktopDocumentLike)
    : undefined;
}

export function isTauriDesktopRuntime(win?: DesktopWindowLike | null): boolean {
  const target = resolveWindow(win);
  if (!target) return false;
  if (isNonNullObject(target.__TAURI_INTERNALS__) || isNonNullObject(target.__TAURI__)) return true;
  const protocol = target.location?.protocol;
  const hostname = target.location?.hostname;
  return protocol === 'tauri:' || hostname === 'tauri.localhost';
}

function resolveTauriInvoke(win?: DesktopWindowLike | null): DesktopInvokeFn | null {
  const target = resolveWindow(win);
  if (!target) return null;
  const coreInvoke = target.__TAURI__?.core?.invoke;
  if (typeof coreInvoke === 'function') return coreInvoke;
  const internalsInvoke = target.__TAURI_INTERNALS__?.invoke;
  return typeof internalsInvoke === 'function' ? internalsInvoke : null;
}

export async function invokeDesktopCommand<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
  win?: DesktopWindowLike | null,
): Promise<T | null> {
  const invoke = resolveTauriInvoke(win);
  if (!invoke) return null;
  try {
    const result = args === undefined ? await invoke<T>(command) : await invoke<T>(command, args);
    return result ?? null;
  } catch {
    return null;
  }
}

export function resolveDefaultDaemonBaseUrl(
  storedUrl?: string | null,
  win?: DesktopWindowLike | null,
): string {
  const trimmed = (storedUrl ?? '').trim();
  if (trimmed.length > 0) return trimmed;
  return isTauriDesktopRuntime(win) ? DEFAULT_DESKTOP_DAEMON_URL : '';
}

function isDocumentUnfocused(doc?: DesktopDocumentLike): boolean {
  if (!doc) return false;
  if (doc.hidden) return true;
  return typeof doc.hasFocus === 'function' ? !doc.hasFocus() : false;
}

export async function notifyDesktopIfUnfocused(
  payload: DesktopNotificationPayload,
  runtime?: DesktopRuntime,
): Promise<boolean> {
  const win = runtime && 'win' in runtime ? resolveWindow(runtime.win) : resolveWindow();
  const doc = runtime && 'doc' in runtime ? resolveDocument(runtime.doc) : resolveDocument();
  if (!isTauriDesktopRuntime(win) || !isDocumentUnfocused(doc)) return false;
  const invoke = resolveTauriInvoke(win);
  if (!invoke) return false;
  try {
    const delivered = await invoke('show_native_notification', { title: payload.title, body: payload.body });
    return delivered !== false;
  } catch {
    return false;
  }
}

function formatNotificationSnippet(raw: string, maxLen = MAX_NOTIFICATION_BODY_LEN): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function resolvePartnerLabel(partnerId: string, context?: DesktopNotificationContext): string | null {
  const match = context?.partners?.find((partner) => partner.partnerId === partnerId);
  const displayName = match?.name?.trim();
  if (displayName) return displayName;
  const fallback = partnerId.trim();
  return fallback || null;
}

function buildPermissionNotification(
  ticket: PermissionTicketRecord,
  context?: DesktopNotificationContext,
): DesktopNotificationPayload | null {
  if (ticket.status !== 'pending') return null;
  const partnerLabel = resolvePartnerLabel(ticket.partnerId, context) ?? 'Partner';
  const summary = ticket.summary.trim();
  const detail = summary && summary !== ticket.toolName ? `${ticket.toolName}: ${summary}` : ticket.toolName;
  return {
    title: 'MBot 权限确认',
    body: formatNotificationSnippet(`${partnerLabel} 请求 ${detail}`),
  };
}

function buildStreamNotification(
  envelope: DaemonStreamEnvelope,
  context?: DesktopNotificationContext,
): DesktopNotificationPayload | null {
  const { payload } = envelope;
  if (payload.type === 'permission_ticket') return buildPermissionNotification(payload.ticket, context);
  if (payload.type !== 'message_created') return null;
  const { message } = payload;
  if (message.senderKind !== 'partner') return null;
  const trimmed = message.content.trim();
  if (!trimmed || trimmed === 'NO_REPLY') return null;
  return {
    title: resolvePartnerLabel(message.senderId, context) ?? 'MBot 新回复',
    body: formatNotificationSnippet(trimmed),
  };
}

export async function notifyDesktopForStreamEnvelope(
  envelope: DaemonStreamEnvelope,
  context?: DesktopNotificationContext,
  runtime?: DesktopRuntime,
): Promise<boolean> {
  if (envelope.isReplay === true) return false;
  const win = runtime && 'win' in runtime ? resolveWindow(runtime.win) : resolveWindow();
  if (!isTauriDesktopRuntime(win)) return false;
  const notification = buildStreamNotification(envelope, context);
  if (!notification) return false;
  return notifyDesktopIfUnfocused(notification, runtime);
}

export function getDesktopStatus(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('get_desktop_status', undefined, win);
}

export function setDaemonPort(port: number, win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_daemon_port', { port }, win);
}

export function setConnectionMode(
  mode: 'local' | 'remote',
  remoteUrl?: string | null,
  remoteName?: string | null,
  win?: DesktopWindowLike | null,
): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>(
    'set_connection_mode',
    { mode, remoteUrl: remoteUrl ?? null, remoteName: remoteName ?? null },
    win,
  );
}


export function setKeepDaemonAlive(enabled: boolean, win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_keep_daemon_alive', { enabled }, win);
}

export function setKeepBrokerAlive(
  enabled: boolean,
  win?: DesktopWindowLike | null,
): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_keep_broker_alive', { enabled }, win);
}

export function ensureDaemonRunning(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('ensure_daemon_running', undefined, win);
}

export function restartDaemon(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  return invokeDesktopCommand<DesktopStatusSnapshot>('restart_daemon', undefined, win);
}

export function restartDesktopBroker(
  force = false,
  win?: DesktopWindowLike | null,
): Promise<DesktopBrokerRestartResult | null> {
  return invokeDesktopCommand<DesktopBrokerRestartResult>('restart_broker', { force }, win);
}

export function pickWorkspaceDirectory(win?: DesktopWindowLike | null): Promise<string | null> {
  return invokeDesktopCommand<string>('pick_workspace_directory', undefined, win);
}

export function pickDirectory(
  defaultPath?: string,
  win?: DesktopWindowLike | null,
): Promise<string | null> {
  const trimmed = defaultPath?.trim();
  return invokeDesktopCommand<string>(
    'pick_directory',
    trimmed ? { defaultPath: trimmed } : {},
    win,
  );
}

export async function setWindowThemeSurface(dark: boolean, win?: DesktopWindowLike | null): Promise<void> {
  await invokeDesktopCommand<void>('set_window_theme_surface', { dark }, win);
}
