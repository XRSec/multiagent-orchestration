/**
 * Purpose: Desktop-browser wake banner offering one-click handoff and opt-in auto-wake into local MBot Desktop via mbot://.
 * Context: Rendered only in non-Tauri desktop browsers (viewport > 768px), dismissible per session via sessionStorage.
 * Exports/Usage: Export OpenInDesktopBanner and pure visibility/preference/wake helpers from './OpenInDesktopBanner.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../utils/desktopBridge.ts, ../../utils/mbotProtocol.ts.
 */
import { useEffect, useState } from 'react';
import { MonitorSmartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/index.ts';
import { isTauriDesktopRuntime } from '../../utils/desktopBridge.ts';
import { convertWebLocationToMbotProtocolUrl, parseMbotProtocolUrl } from '../../utils/mbotProtocol.ts';
import './desktopHandoff.css';

export const WEB_AUTO_WAKE_STORAGE_KEY = 'mbot.webAutoWakeDesktop.v1';
export const WEB_BANNER_DISMISSED_KEY = 'mbot.webBannerDismissed.v1';
const DESKTOP_MIN_VIEWPORT_WIDTH = 768;

let autoWakeTriggeredThisPageLoad = false;

export interface BannerVisibilityInput {
  readonly isDesktopRuntime?: boolean;
  readonly viewportWidth?: number;
  readonly dismissed?: boolean;
}

export interface OpenInDesktopBannerProps {
  readonly forceShow?: boolean;
  readonly targetProtocolUrl?: string;
}

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getSafeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readWebAutoWakePreference(storage: Pick<Storage, 'getItem'> | null = getSafeLocalStorage()): boolean {
  try {
    return storage?.getItem(WEB_AUTO_WAKE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeWebAutoWakePreference(
  enabled: boolean,
  storage: Pick<Storage, 'setItem'> | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(WEB_AUTO_WAKE_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore storage quota or privacy-mode errors */
  }
}

export function readWebBannerDismissed(storage: Pick<Storage, 'getItem'> | null = getSafeSessionStorage()): boolean {
  try {
    return storage?.getItem(WEB_BANNER_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeWebBannerDismissed(
  dismissed: boolean,
  storage: Pick<Storage, 'setItem'> | null = getSafeSessionStorage(),
): void {
  try {
    storage?.setItem(WEB_BANNER_DISMISSED_KEY, dismissed ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

export function shouldShowOpenInDesktopBanner(input?: BannerVisibilityInput): boolean {
  if (!input && typeof window === 'undefined') return false;
  const isDesktop = input?.isDesktopRuntime ?? isTauriDesktopRuntime();
  if (isDesktop) return false;
  const width = input?.viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  if (width <= DESKTOP_MIN_VIEWPORT_WIDTH) return false;
  const dismissed = input?.dismissed ?? readWebBannerDismissed();
  return !dismissed;
}

export function shouldAutoWakeDesktopOnLocation(
  pathname: string,
  search: string,
  autoWakeEnabled: boolean,
  isDesktopRuntime = isTauriDesktopRuntime(),
): boolean {
  if (isDesktopRuntime || !autoWakeEnabled) return false;
  return convertWebLocationToMbotProtocolUrl(pathname, search) !== 'mbot://open';
}

export function triggerMbotProtocolWake(
  protocolUrl: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
): boolean {
  if (!doc?.body || !parseMbotProtocolUrl(protocolUrl)) return false;
  const anchor = doc.createElement('a');
  anchor.href = protocolUrl;
  anchor.style.display = 'none';
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return true;
}

function readWindowLocationSnapshot(): { pathname: string; search: string } {
  if (typeof window === 'undefined') return { pathname: '/', search: '' };
  return { pathname: window.location.pathname, search: window.location.search };
}

function resolveCurrentTargetProtocolUrl(initialUrl: string, overrideUrl?: string): string {
  if (overrideUrl) return overrideUrl;
  if (typeof window === 'undefined') return initialUrl;
  const current = convertWebLocationToMbotProtocolUrl(window.location.pathname, window.location.search);
  if (current === 'mbot://open' && initialUrl.startsWith('mbot://invite/')) return initialUrl;
  return current;
}

function useOpenInDesktopBannerState(targetProtocolUrl?: string) {
  const [initialLoc] = useState(readWindowLocationSnapshot);
  const [dismissed, setDismissed] = useState<boolean>(() => readWebBannerDismissed());
  const [autoWake, setAutoWake] = useState<boolean>(() => readWebAutoWakePreference());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 0,
  );
  const initialProtocolUrl = convertWebLocationToMbotProtocolUrl(initialLoc.pathname, initialLoc.search);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (autoWakeTriggeredThisPageLoad) return;
    if (!shouldAutoWakeDesktopOnLocation(initialLoc.pathname, initialLoc.search, autoWake)) return;
    autoWakeTriggeredThisPageLoad = true;
    triggerMbotProtocolWake(targetProtocolUrl ?? initialProtocolUrl);
  }, [autoWake, initialLoc.pathname, initialLoc.search, initialProtocolUrl, targetProtocolUrl]);

  return {
    dismissed,
    autoWake,
    viewportWidth,
    initialProtocolUrl,
    toggleAutoWake: (next: boolean) => { setAutoWake(next); writeWebAutoWakePreference(next); },
    dismissBanner: () => { writeWebBannerDismissed(true); setDismissed(true); },
  };
}

export function OpenInDesktopBanner({ forceShow, targetProtocolUrl }: OpenInDesktopBannerProps) {
  const { t } = useTranslation('routines');
  const s = useOpenInDesktopBannerState(targetProtocolUrl);
  const visible = forceShow ?? shouldShowOpenInDesktopBanner({ viewportWidth: s.viewportWidth, dismissed: s.dismissed });
  if (!visible) return null;

  return (
    <aside className="mbot-desktop-wake-banner" role="region" aria-label={t('desktopHandoff.bannerAria')} data-testid="open-in-desktop-banner">
      <div className="mbot-desktop-wake-banner__lead">
        <span className="mbot-desktop-wake-banner__badge" aria-hidden="true"><MonitorSmartphone size={14} /></span>
        <div className="mbot-desktop-wake-banner__copy">
          <span className="mbot-desktop-wake-banner__title">{t('desktopHandoff.title')}</span>
          <span className="mbot-desktop-wake-banner__sub">{t('desktopHandoff.subtitle')}</span>
        </div>
      </div>
      <div className="mbot-desktop-wake-banner__actions">
        <label className="mbot-desktop-wake-banner__autowake">
          <input
            type="checkbox"
            checked={s.autoWake}
            data-testid="web-auto-wake-checkbox"
            onChange={(e) => s.toggleAutoWake(e.target.checked)}
          />
          <span>{t('desktopHandoff.autoWakeLabel')}</span>
        </label>
        <Button
          type="button" variant="cta" size="xs" data-testid="open-in-desktop-cta"
          onClick={() => triggerMbotProtocolWake(resolveCurrentTargetProtocolUrl(s.initialProtocolUrl, targetProtocolUrl))}
        >
          {t('desktopHandoff.openInDesktopBtn')}
        </Button>
        <Button type="button" variant="ghost" size="xs" data-testid="dismiss-desktop-banner-btn" onClick={s.dismissBanner}>
          {t('desktopHandoff.continueWebBtn')}
        </Button>
      </div>
    </aside>
  );
}
