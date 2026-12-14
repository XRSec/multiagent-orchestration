/**
 * Purpose: Tauri desktop deep-link listener host and initial ?fedInvite= handoff mounting JoinFederatedGroupDialog.
 * Context: Consumes cold-start pending deep links and live mbot:deep-link events inside App.tsx with 300ms deduplication.
 * Exports/Usage: Export DesktopDeepLinkHost, routeMbotProtocolUrl, readFedInviteFromSearch, and createDeepLinkDeduplicator.
 * Prerequisites: React 19, ../../hooks/useWorkbenchUrlSync.ts, ../../store/daemonStore.ts, ../../utils/desktopBridge.ts, ../../utils/mbotProtocol.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { applyConversationDeepLinkSelection } from '../../hooks/useWorkbenchUrlSync.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { SettingsTabId } from '../../types/index.ts';
import { consumePendingDesktopDeepLink, isTauriDesktopRuntime, listenDesktopDeepLink } from '../../utils/desktopBridge.ts';
import { parseMbotProtocolUrl, type MbotProtocolRoute } from '../../utils/mbotProtocol.ts';
import { navigateToWorkbenchLink, parseInternalWorkbenchLink, type ParsedInternalWorkbenchLink } from '../../utils/workbenchLinkChip.ts';
import { isSettingsTabId } from '../../utils/workbenchRouter.ts';
import { JoinFederatedGroupDialog } from '../federation/JoinFederatedGroupDialog.tsx';

const DEEP_LINK_DEDUP_MS = 300;

export interface DeepLinkRouteDeps {
  readonly openSettings?: (tab: SettingsTabId) => void;
  readonly openInviteDialog?: (token: string) => void;
  readonly navigateChat?: (link: ParsedInternalWorkbenchLink, route: Extract<MbotProtocolRoute, { kind: 'chat' }>) => void;
}

export function readFedInviteFromSearch(search: string): string | null {
  const clean = search.trim();
  if (!clean) return null;
  try {
    const token = new URLSearchParams(clean).get('fedInvite')?.trim() ?? '';
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export function createDeepLinkDeduplicator(windowMs = DEEP_LINK_DEDUP_MS): (url: string, nowMs?: number) => boolean {
  let lastUrl = '';
  let lastTime = 0;
  return (url: string, nowMs = Date.now()): boolean => {
    const clean = url.trim();
    if (!clean) return false;
    if (clean === lastUrl && nowMs - lastTime < windowMs) return false;
    lastUrl = clean;
    lastTime = nowMs;
    return true;
  };
}

function defaultNavigateChat(
  link: ParsedInternalWorkbenchLink,
  route: Extract<MbotProtocolRoute, { kind: 'chat' }>,
): void {
  navigateToWorkbenchLink(link);
  const state = daemonStore.getState();
  if (!state.conversations.some((c) => c.id === route.convId)) return;
  if (state.activeConversationId === route.convId && state.activeThreadId === route.threadId) return;
  void applyConversationDeepLinkSelection({
    convId: route.convId,
    msgId: route.msgId,
    threadId: route.threadId,
    subagentToolCallId: route.subagentToolCallId,
    managedRunId: route.managedRunId,
    isCompanion: route.isCompanion,
    ...(route.process ? { process: route.process } : {}),
  });
}

export function routeMbotProtocolUrl(
  rawUrl: string,
  deps?: DeepLinkRouteDeps,
): MbotProtocolRoute['kind'] | 'ignored' {
  const route = parseMbotProtocolUrl(rawUrl);
  if (!route) return 'ignored';
  if (route.kind === 'open') return 'open';
  if (route.kind === 'settings') {
    const tab: SettingsTabId = isSettingsTabId(route.tab) ? route.tab : 'general';
    (deps?.openSettings ?? ((next) => daemonStore.openSettings(next)))(tab);
    return 'settings';
  }
  if (route.kind === 'invite') {
    deps?.openInviteDialog?.(route.token);
    return 'invite';
  }
  const link = parseInternalWorkbenchLink(rawUrl);
  if (!link) return 'ignored';
  (deps?.navigateChat ?? defaultNavigateChat)(link, route);
  return 'chat';
}

function readInitialFedInvite(): string | null {
  if (typeof window === 'undefined') return null;
  return readFedInviteFromSearch(window.location.search);
}

export function DesktopDeepLinkHost() {
  const [inviteToken, setInviteToken] = useState<string | null>(() => readInitialFedInvite());
  const [inviteOpen, setInviteOpen] = useState<boolean>(() => readInitialFedInvite() !== null);
  const shouldProcessRef = useRef(createDeepLinkDeduplicator());

  const handleDeepLink = useCallback((rawUrl: string) => {
    if (!shouldProcessRef.current(rawUrl)) return;
    routeMbotProtocolUrl(rawUrl, {
      openInviteDialog: (token) => {
        setInviteToken(token);
        setInviteOpen(true);
      },
    });
  }, []);

  useEffect(() => {
    if (!isTauriDesktopRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void consumePendingDesktopDeepLink().then((pending) => {
      if (!disposed && pending) handleDeepLink(pending);
    });
    void listenDesktopDeepLink((url) => {
      if (disposed) return;
      void consumePendingDesktopDeepLink();
      handleDeepLink(url);
    }).then((fn) => {
      if (disposed) fn?.();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleDeepLink]);

  return (
    <JoinFederatedGroupDialog
      open={inviteOpen}
      initialInvite={inviteToken}
      onClose={() => {
        setInviteOpen(false);
        setInviteToken(null);
      }}
    />
  );
}
