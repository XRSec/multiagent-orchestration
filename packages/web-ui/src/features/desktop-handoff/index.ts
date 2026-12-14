/**
 * Purpose: Barrel exports for desktop-handoff (Web wake banner and Tauri deep-link host).
 * Context: Consumed by App.tsx and unit tests.
 * Exports/Usage: Export OpenInDesktopBanner, DesktopDeepLinkHost, and pure handoff helpers.
 * Prerequisites: ./OpenInDesktopBanner.tsx, ./DesktopDeepLinkHost.tsx.
 */
export {
  DesktopDeepLinkHost,
  createDeepLinkDeduplicator,
  readFedInviteFromSearch,
  routeMbotProtocolUrl,
  type DeepLinkRouteDeps,
} from './DesktopDeepLinkHost.tsx';
export {
  OpenInDesktopBanner,
  WEB_AUTO_WAKE_STORAGE_KEY,
  WEB_BANNER_DISMISSED_KEY,
  readWebAutoWakePreference,
  readWebBannerDismissed,
  shouldAutoWakeDesktopOnLocation,
  shouldShowOpenInDesktopBanner,
  triggerMbotProtocolWake,
  writeWebAutoWakePreference,
  writeWebBannerDismissed,
  type BannerVisibilityInput,
  type OpenInDesktopBannerProps,
} from './OpenInDesktopBanner.tsx';
