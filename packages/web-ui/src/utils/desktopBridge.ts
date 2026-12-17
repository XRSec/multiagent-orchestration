/**
 * Purpose: Browser-safe Tauri desktop runtime detection, IPC bridge, default daemon URL resolution, and unfocused native notifications.
 * Context: Allows @multiagent/web-ui to run identically in browsers and inside the Tauri 2 macOS shell with zero @tauri-apps/* deps.
 * Exports/Usage: Export DEFAULT_DESKTOP_DAEMON_URL, runtime detection, IPC wrappers, and SSE envelope notification helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import type { ConversationRecord, DaemonStreamEnvelope, PermissionTicketRecord, RegisteredPartnerRecord } from '../types/index.ts';

export const DEFAULT_DESKTOP_DAEMON_URL = 'http://127.0.0.1:4310';
const MAX_NOTIFICATION_BODY_LEN = 120;

export type DesktopInvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;
export type DesktopEventUnlistenFn = () => void;
export type DesktopEventListenFn = <T = unknown>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<DesktopEventUnlistenFn>;

export interface DesktopWindowLike {
  __TAURI__?: {
    core?: { invoke?: DesktopInvokeFn };
    event?: { listen?: DesktopEventListenFn };
  } | null;
  __TAURI_INTERNALS__?: { invoke?: DesktopInvokeFn } | null;
  location?: { protocol?: string; hostname?: string } | null;
  navigator?: { userAgent?: string } | null;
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
  conversations?: readonly Pick<ConversationRecord, 'id' | 'kind' | 'title' | 'dedicatedPartnerId'>[];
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
  readonly notchIslandEnabled?: boolean;
}

export interface DesktopNotchNotificationPayload {
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly conversationId?: string | null;
  readonly threadId?: string | null;
}

export interface DesktopNotchRecentItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly running: boolean;
  readonly active: boolean;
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

const knownDesktopStatusByWindow = new WeakMap<object, DesktopStatusSnapshot>();

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isMobilePlatformName(platform?: string | null): boolean {
  const normalized = (platform ?? '').trim().toLowerCase();
  return normalized === 'android' || normalized === 'ios';
}

function readNavigatorUserAgent(win?: DesktopWindowLike | null): string {
  const target = resolveWindow(win);
  if (typeof target?.navigator?.userAgent === 'string') return target.navigator.userAgent;
  if (win !== undefined) return '';
  return typeof globalThis.navigator === 'object' && typeof globalThis.navigator?.userAgent === 'string'
    ? globalThis.navigator.userAgent
    : '';
}

export function isTauriMobileRuntime(
  win?: DesktopWindowLike | null,
  status?: Pick<DesktopStatusSnapshot, 'platform'> | null,
): boolean {
  if (status?.platform) return isMobilePlatformName(status.platform);
  const target = resolveWindow(win);
  if (!target || !isTauriDesktopRuntime(target)) return false;
  const cached = knownDesktopStatusByWindow.get(target);
  if (cached?.platform) return isMobilePlatformName(cached.platform);
  return /\bAndroid\b/i.test(readNavigatorUserAgent(win));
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

export const isDesktopEnvironment = isTauriDesktopRuntime;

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
  if (isTauriMobileRuntime(win)) return '';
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

function resolveGroupTitle(conversationId: string | undefined, context?: DesktopNotificationContext): string | null {
  if (!conversationId) return null;
  const conv = context?.conversations?.find((item) => item.id === conversationId);
  if (!conv || conv.kind !== 'group' || conv.dedicatedPartnerId?.trim()) return null;
  const title = conv.title.trim();
  return title || null;
}

function buildPermissionNotification(
  ticket: PermissionTicketRecord,
  context?: DesktopNotificationContext,
): DesktopNotificationPayload | null {
  if (ticket.status !== 'pending') return null;
  const partnerLabel = resolvePartnerLabel(ticket.partnerId, context) ?? 'Partner';
  const groupTitle = resolveGroupTitle(ticket.conversationId, context);
  const summary = ticket.summary.trim();
  const detail = summary && summary !== ticket.toolName ? `${ticket.toolName}: ${summary}` : ticket.toolName;
  return {
    title: groupTitle
      ? i18n.t('workspace:utils.permissionTitleGroup', { group: groupTitle })
      : i18n.t('workspace:utils.permissionTitleDefault'),
    body: formatNotificationSnippet(i18n.t('workspace:utils.permissionBody', { partner: partnerLabel, detail })),
  };
}

function formatGroupNotificationBody(groupTitle: string | null, partnerLabel: string | null, content: string): string {
  const text = groupTitle && partnerLabel && groupTitle !== partnerLabel ? `${partnerLabel}: ${content}` : content;
  return formatNotificationSnippet(text);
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
  const partnerLabel = resolvePartnerLabel(message.senderId, context);
  const groupTitle = resolveGroupTitle(message.conversationId, context);
  return {
    title: groupTitle ?? partnerLabel ?? i18n.t('workspace:utils.newReplyTitleDefault'),
    body: formatGroupNotificationBody(groupTitle, partnerLabel, trimmed),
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

export async function getDesktopStatus(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  const status = await invokeDesktopCommand<DesktopStatusSnapshot>('get_desktop_status', undefined, win);
  const target = resolveWindow(win);
  if (target && status) knownDesktopStatusByWindow.set(target, status);
  return status;
}

export async function setDaemonPort(port: number, win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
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


export async function setKeepDaemonAlive(enabled: boolean, win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_keep_daemon_alive', { enabled }, win);
}

export async function setKeepBrokerAlive(
  enabled: boolean,
  win?: DesktopWindowLike | null,
): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_keep_broker_alive', { enabled }, win);
}

export async function ensureDaemonRunning(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopStatusSnapshot>('ensure_daemon_running', undefined, win);
}

export async function restartDaemon(win?: DesktopWindowLike | null): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopStatusSnapshot>('restart_daemon', undefined, win);
}

export async function restartDesktopBroker(
  force = false,
  win?: DesktopWindowLike | null,
): Promise<DesktopBrokerRestartResult | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopBrokerRestartResult>('restart_broker', { force }, win);
}

export async function pickWorkspaceDirectory(win?: DesktopWindowLike | null): Promise<string | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<string>('pick_workspace_directory', undefined, win);
}

export async function pickDirectory(
  defaultPath?: string,
  win?: DesktopWindowLike | null,
): Promise<string | null> {
  if (isTauriMobileRuntime(win)) return null;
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

export async function setNotchIslandEnabled(
  enabled: boolean,
  win?: DesktopWindowLike | null,
): Promise<DesktopStatusSnapshot | null> {
  if (isTauriMobileRuntime(win)) return null;
  return invokeDesktopCommand<DesktopStatusSnapshot>('set_notch_island_enabled', { enabled }, win);
}

export async function showNotchNotification(
  payload: DesktopNotchNotificationPayload,
  win?: DesktopWindowLike | null,
): Promise<boolean> {
  if (isTauriMobileRuntime(win)) return false;
  const result = await invokeDesktopCommand<boolean>(
    'show_notch_notification',
    {
      kind: payload.kind,
      title: payload.title,
      body: payload.body,
      conversationId: payload.conversationId ?? null,
      threadId: payload.threadId ?? null,
    },
    win,
  );
  return result === true;
}

export async function playDesktopNotificationSound(
  tone: 'done' | 'confirm' | 'error',
  win?: DesktopWindowLike | null,
): Promise<boolean> {
  if (isTauriMobileRuntime(win)) return false;
  const result = await invokeDesktopCommand<boolean>('play_notification_sound', { tone }, win);
  return result === true;
}

export async function syncNotchRecentConversations(
  items: readonly DesktopNotchRecentItem[],
  win?: DesktopWindowLike | null,
): Promise<boolean> {
  if (!isTauriDesktopRuntime(win) || isTauriMobileRuntime(win)) return false;
  const invoke = resolveTauriInvoke(win);
  if (!invoke) return false;
  try {
    const result = await invoke<boolean | void>('sync_notch_recent_conversations', { items });
    return result !== false;
  } catch {
    return false;
  }
}

export async function setDesktopDockBadge(
  count: number,
  win?: DesktopWindowLike | null,
): Promise<boolean> {
  if (!isDesktopEnvironment(win) || isTauriMobileRuntime(win)) return false;
  const invoke = resolveTauriInvoke(win);
  if (!invoke) return false;
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  try {
    await invoke<void>('set_dock_badge', { count: normalized });
    return true;
  } catch {
    return false;
  }
}

export async function listenDesktopEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void,
  win?: DesktopWindowLike | null,
): Promise<DesktopEventUnlistenFn | null> {
  const target = resolveWindow(win);
  const listen = target?.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return null;
  try {
    const unlisten = await listen<T>(eventName, (event) => {
      handler(event.payload);
    });
    return typeof unlisten === 'function' ? unlisten : null;
  } catch {
    return null;
  }
}

function isSafeExternalHttpUrl(raw: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export async function openExternalUrl(url: string, win?: DesktopWindowLike | null): Promise<boolean> {
  if (!isTauriDesktopRuntime(win) || !isSafeExternalHttpUrl(url)) return false;
  const result = await invokeDesktopCommand<boolean>('open_external_url', { url: url.trim() }, win);
  return result === true;
}

export async function consumePendingDesktopDeepLink(win?: DesktopWindowLike | null): Promise<string | null> {
  if (!isTauriDesktopRuntime(win)) return null;
  const raw = await invokeDesktopCommand<string | null>('consume_pending_deep_link', undefined, win);
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

export function listenDesktopDeepLink(
  handler: (url: string) => void,
  win?: DesktopWindowLike | null,
): Promise<DesktopEventUnlistenFn | null> {
  if (!isTauriDesktopRuntime(win)) return Promise.resolve(null);
  return listenDesktopEvent<string>('mbot:deep-link', handler, win);
}
