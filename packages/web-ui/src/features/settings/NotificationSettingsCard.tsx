/**
 * Purpose: Minimal dual-layer notification settings card mounted in GeneralSettingsSection.
 * Context: Provides enabled switch (mbot.notifications.v1), browser permission badge/grant CTA, and POST /api/notifications test trigger.
 * Exports/Usage: Export NotificationSettingsCard, NotificationSettingsCardProps, BrowserNotificationState, and resolveBrowserNotificationState.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/notification*.ts.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, BellRing, Globe, Send, Sparkles } from 'lucide-react';
import { Badge, Button, Switch, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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

const PERMISSION_TONES: Record<Exclude<BrowserNotificationState, 'desktop'>, BadgeTone> = {
  granted: 'ok',
  default: 'neutral',
  denied: 'warn',
  http_fallback: 'info',
};

function resolvePermissionMeta(
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
  state: Exclude<BrowserNotificationState, 'desktop'>,
): PermissionBadgeMeta {
  return {
    label: t(`notifications.permissionMeta.${state}.label`),
    tone: PERMISSION_TONES[state],
    desc: t(`notifications.permissionMeta.${state}.desc`),
  };
}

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
      showToast({ kind: 'warning', title: i18n.t('settings:notifications.testNotSentTitle'), detail: i18n.t('settings:notifications.testNotSentDetail') });
    } else if (!enabled) {
      showToast({ kind: 'warning', title: i18n.t('settings:notifications.localDisabledTitle'), detail: i18n.t('settings:notifications.localDisabledDetail') });
    }
  } catch (err) {
    showToast({
      kind: 'error',
      title: i18n.t('settings:notifications.sendTestFailedTitle'),
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

function NotificationToggleRow({ enabled }: { enabled: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Bell size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{t('notifications.toggleRowTitle')}</span>
          <span className="mbot-shortcut-row__desc">{t('notifications.toggleRowDesc')}</span>
        </div>
      </div>
      <Switch
        checked={enabled}
        ariaLabel={t('notifications.toggleRowAria')}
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
  const { t } = useTranslation('settings');
  return (
    <label className="mbot-shortcut-row" data-testid="notification-needs-attention-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <BellRing size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{t('notifications.needsAttentionTitle')}</span>
          <span className="mbot-shortcut-row__desc">{t('notifications.needsAttentionDesc')}</span>
        </div>
      </div>
      <Switch
        checked={mode === 'needs_attention'}
        disabled={!enabled}
        ariaLabel={t('notifications.needsAttentionAria')}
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
  const { t } = useTranslation('settings');
  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Sparkles size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{t('notifications.notchTitle')}</span>
          <span className="mbot-shortcut-row__desc">{t('notifications.notchDesc')}</span>
        </div>
      </div>
      <Switch
        checked={enabled}
        disabled={disabled}
        ariaLabel={t('notifications.notchAria')}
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
  const { t } = useTranslation('settings');
  const meta = resolvePermissionMeta(t, state);
  return (
    <div className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Globe size={15} aria-hidden="true" />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{t('notifications.browserPermTitle')}</span>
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
            {t('notifications.authorizeBtn')}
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
        showToast({ kind: 'warning', title: i18n.t('settings:notifications.notchFailedTitle'), detail: i18n.t('settings:notifications.notchFailedDetail') });
        return;
      }
      setDesktopPlatform(updated.platform); setNotchEnabled(updated.notchIslandEnabled ?? next);
    } finally { setNotchBusy(false); }
  };
  return { effectiveState, requesting, testing, notchEnabled, desktopPlatform, notchBusy, handleRequestPermission, handleSendTest, handleToggleNotch };
}

export function NotificationSettingsCard({ browserStateOverride }: NotificationSettingsCardProps) {
  const { t } = useTranslation('settings');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const enabled = useNotificationEnabled();
  const mode = useNotificationMode();
  const state = useNotificationCardState(daemonBaseUrl, enabled, browserStateOverride);
  const showNotchRow = state.effectiveState === 'desktop' && (state.desktopPlatform === null || state.desktopPlatform === 'macos');

  return (
    <section className="mbot-settings-card" aria-label={t('notifications.ariaLabel')} data-testid="notification-settings-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('notifications.title')}</h3>
          <p className="mbot-settings-card__desc">
            {state.effectiveState === 'desktop' ? t('notifications.desktopDesc') : t('notifications.webDesc')}
          </p>
        </div>
        <Button variant="secondary" size="sm" loading={state.testing} data-testid="notification-test-btn" onClick={() => void state.handleSendTest()}>
          <Send size={13} aria-hidden="true" />
          <span>{t('notifications.sendTestBtn')}</span>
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
