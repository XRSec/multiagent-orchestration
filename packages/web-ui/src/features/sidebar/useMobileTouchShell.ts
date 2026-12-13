/**
 * Purpose: Composed mobile touch shell hook wiring swipe drawer gestures and layered popstate back-stack for App.tsx.
 * Context: Keeps App.tsx under its 500L line budget while subscribing to file-viewer, workspace-hub, and right-inspector stores.
 * Exports/Usage: Export useMobileTouchShell from './useMobileTouchShell.ts'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../file-viewer/fileViewerStore.ts, ../workspace-hub/*.
 */
import { daemonStore } from '../../store/daemonStore.ts';
import { closeFileViewer, useFileViewerStore } from '../file-viewer/fileViewerStore.ts';
import { closeRightInspector, useRightInspectorTarget } from '../workspace-hub/rightInspectorStore.ts';
import { closeWorkspaceHub, useWorkspaceHubStore } from '../workspace-hub/workspaceHubStore.ts';
import { useMobileBackStack } from './useMobileBackStack.ts';
import { useMobileSwipeGestures } from './useMobileSwipeGestures.ts';

export interface MobileTouchShellNav {
  readonly isMobile: boolean;
  readonly mobileSidebarOpen: boolean;
  readonly setMobileSidebarOpen: (open: boolean) => void;
}

export function useMobileTouchShell(mobile: MobileTouchShellNav, isSettingsOpen: boolean): void {
  const fileViewerOpen = useFileViewerStore((s) => s.open);
  const hubOpen = useWorkspaceHubStore().open;
  const inspectorOpen = useRightInspectorTarget() !== null;
  const rightDrawerOpen = hubOpen || inspectorOpen;

  const closeRightDrawer = (): void => {
    closeWorkspaceHub();
    closeRightInspector();
  };

  useMobileSwipeGestures({
    isMobile: mobile.isMobile,
    isSettingsOpen,
    mobileSidebarOpen: mobile.mobileSidebarOpen,
    rightDrawerOpen,
    onOpenLeftSidebar: () => mobile.setMobileSidebarOpen(true),
    onCloseLeftSidebar: () => mobile.setMobileSidebarOpen(false),
    onCloseRightDrawer: closeRightDrawer,
  });

  useMobileBackStack({
    isMobile: mobile.isMobile,
    fileViewerOpen,
    rightDrawerOpen,
    mobileSidebarOpen: mobile.mobileSidebarOpen,
    isSettingsOpen,
    onCloseFileViewer: closeFileViewer,
    onCloseRightDrawer: closeRightDrawer,
    onCloseLeftSidebar: () => mobile.setMobileSidebarOpen(false),
    onCloseSettings: () => daemonStore.closeSettings(),
  });
}
