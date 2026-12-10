/**
 * Purpose: Minimal dual-layer notification settings card mounted in GeneralSettingsSection.
 * Context: Provides enabled switch (mbot.notifications.v1), browser permission badge/grant CTA, and POST /api/notifications test trigger.
 * Exports/Usage: Export NotificationSettingsCard, NotificationSettingsCardProps, BrowserNotificationState, and resolveBrowserNotificationState.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/notification*.ts.
 */
import { useEffect, useState } from 'react';
import { Bell, Globe, Send } from 'lucide-react';
import { Badge, Button, Switch, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { isTauriDesktopRuntime } from '../../utils/desktopBridge.ts';
import type { NotificationWindowLike } from '../../utils/notificationDispatcher.ts';
import {
  postTestNotification,
  useNotificationEnabled,
  writeNotificationEnabled,
} from '../../utils/notificationPreferences.ts';

export type BrowserNotificationState = 'desktop' | 'granted' | 'default' | 'denied' | 'http_fallback';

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

export function NotificationSettingsCard({ browserStateOverride }: NotificationSettingsCardProps) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const enabled = useNotificationEnabled();
  const [detectedState, setDetectedState] = useState<BrowserNotificationState>(() =>
    browserStateOverride ?? resolveBrowserNotificationState(),
  );
  const [requesting, setRequesting] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (browserStateOverride === undefined) setDetectedState(resolveBrowserNotificationState());
  }, [browserStateOverride]);

  const effectiveState = browserStateOverride ?? detectedState;
  const handleRequestPermission = async (): Promise<void> => {
    setRequesting(true);
    try { setDetectedState(await requestBrowserPermission()); }
    finally { setRequesting(false); }
  };
  const handleSendTest = async (): Promise<void> => {
    setTesting(true);
    try { await dispatchTestNotification(daemonBaseUrl, enabled); }
    finally { setTesting(false); }
  };

  return (
    <section className="mbot-settings-card" aria-label="消息通知设置" data-testid="notification-settings-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">消息通知</h3>
          <p className="mbot-settings-card__desc">
            由后端统一触发：Desktop 走系统原生通知，网页端优先浏览器通知并在纯 HTTP/移动端自动降级为标签页提醒。
          </p>
        </div>
        <Button variant="secondary" size="sm" loading={testing} data-testid="notification-test-btn" onClick={() => void handleSendTest()}>
          <Send size={13} aria-hidden="true" />
          <span>发送测试通知</span>
        </Button>
      </div>
      <div className="mbot-shortcut-rows">
        <NotificationToggleRow enabled={enabled} />
        {effectiveState !== 'desktop' ? (
          <BrowserPermissionRow state={effectiveState} requesting={requesting} onRequest={() => void handleRequestPermission()} />
        ) : null}
      </div>
    </section>
  );
}
