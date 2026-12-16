/**
 * Purpose: Lightweight React context for mobile drawer sidebar state and toggle actions.
 * Context: Allows App, SidebarPane, ConversationHeaderBar, and SettingsView to coordinate the mobile slide-over sidebar without prop drilling.
 * Exports/Usage: Export MobileNavContext, MobileNavContextValue, and useMobileNav.
 * Prerequisites: React 19.
 */
import { createContext, useContext } from 'react';

export interface MobileNavContextValue {
  isMobile: boolean;
  mobileSidebarOpen: boolean;
  openMobileSidebar: () => void;
  closeMobileSidebar: () => void;
  toggleMobileSidebar: () => void;
  hoverOpenMobileSidebar?: (immediate?: boolean) => void;
  scheduleCloseMobileSidebar?: () => void;
}

const DEFAULT_MOBILE_NAV: MobileNavContextValue = {
  isMobile: false,
  mobileSidebarOpen: false,
  openMobileSidebar: () => undefined,
  closeMobileSidebar: () => undefined,
  toggleMobileSidebar: () => undefined,
};

export const MobileNavContext = createContext<MobileNavContextValue>(DEFAULT_MOBILE_NAV);

export function useMobileNav(): MobileNavContextValue {
  return useContext(MobileNavContext);
}
