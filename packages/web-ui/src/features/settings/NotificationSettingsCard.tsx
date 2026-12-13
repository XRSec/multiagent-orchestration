/**
 * Purpose: Minimal dual-layer notification settings card mounted in GeneralSettingsSection.
 * Context: Provides enabled switch (mbot.notifications.v1), browser permission badge/grant CTA, and POST /api/notifications test trigger.
 * Exports/Usage: Export NotificationSettingsCard, NotificationSettingsCardProps, BrowserNotificationState, and resolveBrowserNotificationState.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/notification*.ts.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Bell, BellRing, Globe, Send, Sparkles } from 'lucide-react';
import { Badge, Button, Switch, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  getDesktopStatus,
  isTauriDesktopRuntime,
  setNotchIslandEnabled,
} from '../../utils/desktopBridge.ts';
import type { NotificationWindowLike } from '../../utils/notificationDispatcher.ts';
import {
  postTestNotification,
  useNotificationEnabled,
  writeNotificationEnabled,
} from '../../utils/notificationPreferences.ts';

export type BrowserNotificationState = 'desktop' | 'granted' | 'default' | 'denied' | 'http_fallback';
export type NotificationTriggerMode = 'all' | 'needs_attention';
export const NOTIFICATION_MODE_STORAGE_KEY = 'mbot.notifications.mode.v1';

const modeListeners = new Set<() => void>();
let fallbackNotificationMode: NotificationTriggerMode = 'all';

function resolveModeStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  if (typeof globalThis.window === 'undefined') return null;
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function readNotificationMode(storage?: Storage | null): NotificationTriggerMode {
  const target = resolveModeStorage(storage);
  if (!target) return fallbackNotificationMode;
  try {
    const raw = target.getItem(NOTIFICATION_MODE_STORAGE_KEY);
    return raw === 'needs_attention' ? 'needs_attention' : 'all';
  } catch {
    return 'all';
  }
}

export function writeNotificationMode(mode: NotificationTriggerMode, storage?: Storage | null): NotificationTriggerMode {
  const next: NotificationTriggerMode = mode === 'needs_attention' ? 'needs_attention' : 'all';
  fallbackNotificationMode = next;
  const target = resolveModeStorage(storage);
  if (target) {
    try { target.setItem(NOTIFICATION_MODE_STORAGE_KEY, next); } catch { /* ignore storage write error */ }
  }
  for (const listener of modeListeners) listener();
  return next;
}

function subscribeNotificationMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => { modeListeners.delete(listener); };
}

function useNotificationMode(): NotificationTriggerMode {
  return useSyncExternalStore(subscribeNotificationMode, () => readNotificationMode(), () => 'all');
}

export interface NotificationSettingsCardProps {
  readonly browserStateOverride?: BrowserNotificationState;
}

interface PermissionBadgeMeta {
  readonly label: string;
  readonly tone: BadgeTone;
  readonly desc: string;
}

const PERMISSION_META: Record<Exclude<BrowserNotificationState, 'desktop'>, PermissionBadgeMeta> = {
  granted: {
    label: '已授权',
    tone: 'ok',
    desc: '浏览器已授权原生系统通知，切换标签页时将弹出桌面提醒并支持点击直达会话。',
  },
  default: {
    label: '未授权',
    tone: 'neutral',
    desc: '尚未授权浏览器原生通知，授权后可在标签页后台运行时接收系统提醒。',
  },
  denied: {
    label: '已拦截',
    tone: 'warn',
    desc: '浏览器已拦截通知权限，请在地址栏站点设置中重新允许；当前自动使用标签页降级提醒。',
  },
  http_fallback: {
    label: '纯 HTTP 降级模式',
    tone: 'info',
    desc: '当前环境不支持 Web Notification（如纯 HTTP 局域网 IP 或移动端浏览器），将自动使用标签页未读角标与站内提示。',
  },
};

function resolveTargetWindow(win?: NotificationWindowLike | null): NotificationWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as NotificationWindowLike)
    : undefined;
}

export function resolveBrowserNotificationState(win?: NotificationWindowLike | null): BrowserNotificationState {
  const target = resolveTargetWindow(win);
  if (isTauriDesktopRuntime(target)) return 'desktop';
  if (!target || target.isSecureContext === false || typeof target.Notification !== 'function') {
    return 'http_fallback';
  }
  const permission = target.Notification.permission;
  if (permission === 'granted' || permission === 'denied') return permission;
  return 'default';
}

async function requestBrowserPermission(): Promise<BrowserNotificationState> {
  const win = typeof globalThis.window === 'object' ? (globalThis.window as NotificationWindowLike) : undefined;
  const requestFn = win?.Notification?.requestPermission;
  if (typeof requestFn !== 'function') return resolveBrowserNotificationState(win);
  try {
    await requestFn.call(win?.Notification);
  } catch {
    // Ignore permission prompt errors and re-read state.
  }
  return resolveBrowserNotificationState(win);
}

async function dispatchTestNotification(daemonBaseUrl: string, enabled: boolean): Promise<void> {
  try {
    const result = await postTestNotification(daemonBaseUrl);
    if (!result.published) {
      showToast({ kind: 'warning', title: '测试通知未发送', detail: '后端已过滤或跳过本次通知。' });
    } else if (!enabled) {
      showToast({ kind: 'warning', title: '本地通知已关闭', detail: '后端已推送测试事件，但当前端开关已禁用展示。' });
    }
  } catch (err) {
    showToast({
      kind: 'error',
      title: '发送测试通知失败',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

function NotificationToggleRow({ enabled }: { enabled: boolean }) {
  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Bell size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">开启消息通知</span>
          <span className="mbot-shortcut-row__desc">关闭后本客户端将静默忽略所有实时通知提醒（不影响会话消息接收）。</span>
        </div>
      </div>
      <Switch
        checked={enabled}
        ariaLabel="开启消息通知"
        data-testid="notification-enabled-switch"
        onCheckedChange={(next) => {
          writeNotificationEnabled(next);
        }}
      />
    </label>
  );
}

function NeedsAttentionToggleRow({
  enabled,
  mode,
}: {
  enabled: boolean;
  mode: NotificationTriggerMode;
}) {
  return (
    <label className="mbot-shortcut-row" data-testid="notification-needs-attention-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <BellRing size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">仅需介入时提醒</span>
          <span className="mbot-shortcut-row__desc">
            仅需介入时提醒（跳过常规完成，仅在审批/提问/异常时推送）
          </span>
        </div>
      </div>
      <Switch
        checked={mode === 'needs_attention'}
        disabled={!enabled}
        ariaLabel="仅需介入时提醒"
        data-testid="notification-needs-attention-switch"
        onCheckedChange={(next) => {
          writeNotificationMode(next ? 'needs_attention' : 'all');
        }}
      />
    </label>
  );
}

function NotchIslandToggleRow({
  enabled,
  disabled,
  onToggle,
}: {
  enabled: boolean;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Sparkles size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">macOS 刘海灵动岛</span>
          <span className="mbot-shortcut-row__desc">
            在顶部物理刘海区域常驻展示任务完成、需确认与报错动态（后台隐藏主窗口时仍可见）。
          </span>
        </div>
      </div>
      <Switch
        checked={enabled}
        disabled={disabled}
        ariaLabel="开启 macOS 刘海灵动岛"
        data-testid="notification-notch-switch"
        onCheckedChange={onToggle}
      />
    </label>
  );
}

function BrowserPermissionRow({
  state,
  requesting,
  onRequest,
}: {
  state: Exclude<BrowserNotificationState, 'desktop'>;
  requesting: boolean;
  onRequest: () => void;
}) {
  const meta = PERMISSION_META[state];
  return (
    <div className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Globe size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">浏览器通知权限</span>
          <span className="mbot-shortcut-row__desc">{meta.desc}</span>
        </div>
      </div>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <Badge tone={meta.tone} size="xs" data-testid="notification-permission-badge">
          {meta.label}
        </Badge>
        {state === 'default' ? (
          <Button
            variant="secondary"
            size="xs"
            loading={requesting}
            data-testid="notification-request-permission-btn"
            onClick={onRequest}
          >
            授权浏览器通知
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function useNotificationCardState(daemonBaseUrl: string, enabled: boolean, browserStateOverride?: BrowserNotificationState) {
  const [detectedState, setDetectedState] = useState<BrowserNotificationState>(() => browserStateOverride ?? resolveBrowserNotificationState());
  const [requesting, setRequesting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notchEnabled, setNotchEnabled] = useState(true);
  const [desktopPlatform, setDesktopPlatform] = useState<string | null>(null);
  const [notchBusy, setNotchBusy] = useState(false);
  useEffect(() => { if (browserStateOverride === undefined) setDetectedState(resolveBrowserNotificationState()); }, [browserStateOverride]);
  const effectiveState = browserStateOverride ?? detectedState;
  useEffect(() => {
    if (effectiveState !== 'desktop') return;
    let cancelled = false;
    void getDesktopStatus().then((status) => {
      if (cancelled || !status) return;
      setDesktopPlatform(status.platform);
      setNotchEnabled(status.notchIslandEnabled ?? true);
    });
    return () => { cancelled = true; };
  }, [effectiveState]);
  const handleRequestPermission = async (): Promise<void> => {
    setRequesting(true);
    try { setDetectedState(await requestBrowserPermission()); } finally { setRequesting(false); }
  };
  const handleSendTest = async (): Promise<void> => {
    setTesting(true);
    try { await dispatchTestNotification(daemonBaseUrl, enabled); } finally { setTesting(false); }
  };
  const handleToggleNotch = async (next: boolean): Promise<void> => {
    const prev = notchEnabled;
    setNotchEnabled(next); setNotchBusy(true);
    try {
      const updated = await setNotchIslandEnabled(next);
      if (!updated) {
        setNotchEnabled(prev);
        showToast({ kind: 'warning', title: '切换刘海灵动岛失败', detail: '未能同步到桌面端配置，已恢复原状态。' });
        return;
      }
      setDesktopPlatform(updated.platform); setNotchEnabled(updated.notchIslandEnabled ?? next);
    } finally { setNotchBusy(false); }
  };
  return { effectiveState, requesting, testing, notchEnabled, desktopPlatform, notchBusy, handleRequestPermission, handleSendTest, handleToggleNotch };
}

export function NotificationSettingsCard({ browserStateOverride }: NotificationSettingsCardProps) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const enabled = useNotificationEnabled();
  const mode = useNotificationMode();
  const state = useNotificationCardState(daemonBaseUrl, enabled, browserStateOverride);
  const showNotchRow = state.effectiveState === 'desktop' && (state.desktopPlatform === null || state.desktopPlatform === 'macos');

  return (
    <section className="mbot-settings-card" aria-label="消息通知设置" data-testid="notification-settings-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">消息通知</h3>
          <p className="mbot-settings-card__desc">
            {state.effectiveState === 'desktop'
              ? '由后端统一触发：Desktop 走系统原生通知与 macOS 刘海灵动岛，系统通知不可用时自动播放分层提示音并降级展示。'
              : '由后端统一触发：网页端优先浏览器通知，并在纯 HTTP/移动端自动降级为标签页提醒。'}
          </p>
        </div>
        <Button variant="secondary" size="sm" loading={state.testing} data-testid="notification-test-btn" onClick={() => void state.handleSendTest()}>
          <Send size={13} aria-hidden="true" />
          <span>发送测试通知</span>
        </Button>
      </div>
      <div className="mbot-shortcut-rows">
        <NotificationToggleRow enabled={enabled} />
        <NeedsAttentionToggleRow enabled={enabled} mode={mode} />
        {showNotchRow ? (
          <NotchIslandToggleRow enabled={state.notchEnabled} disabled={state.notchBusy} onToggle={(next) => { void state.handleToggleNotch(next); }} />
        ) : null}
        {state.effectiveState !== 'desktop' ? (
          <BrowserPermissionRow state={state.effectiveState} requesting={state.requesting} onRequest={() => void state.handleRequestPermission()} />
        ) : null}
      </div>
    </section>
  );
}
