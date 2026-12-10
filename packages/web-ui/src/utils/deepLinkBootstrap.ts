/**
 * Purpose: Runtime bootstrapper wiring daemonStore, serverProfilesStore, and desktopBridge into deepLinks.ts.
 * Context: Keeps deepLinks.ts free of store/DOM imports while resolving shareable HTTP/HTTPS origins for Desktop, dev, and remote modes.
 * Exports/Usage: Export resolveDaemonShareableBaseUrl and installDeepLinkBaseUrlResolver; call installDeepLinkBaseUrlResolver() in src/main.tsx.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../store/daemonStore.ts, ../store/serverProfilesStore.ts, ./desktopBridge.ts, ./deepLinks.ts.
 */
import { daemonStore } from '../store/daemonStore.ts';
import { isRemoteServerActive } from '../store/serverProfilesStore.ts';
import { isTauriDesktopRuntime } from './desktopBridge.ts';
import { registerDeepLinkBaseUrlResolver, resolveShareableBaseUrl } from './deepLinks.ts';

export interface DeepLinkBootstrapDeps {
  readonly getDaemonState?: () => {
    readonly daemonBaseUrl: string;
    readonly settings: {
      readonly remoteAccess: {
        readonly connectionMode: 'local' | 'remote';
        readonly publicBaseUrl: string;
      };
    };
  };
  readonly isRemoteActive?: () => boolean;
  readonly isDesktop?: () => boolean;
  readonly getWindowLocation?: () => { readonly origin: string; readonly pathname: string } | null;
}

function readDefaultWindowLocation(): { readonly origin: string; readonly pathname: string } | null {
  if (typeof window === 'undefined' || !window.location) return null;
  return { origin: window.location.origin, pathname: window.location.pathname };
}

export function resolveDaemonShareableBaseUrl(deps?: DeepLinkBootstrapDeps): string {
  const state = (deps?.getDaemonState ?? (() => daemonStore.getState()))();
  const isRemoteActive = deps?.isRemoteActive ?? isRemoteServerActive;
  const isDesktop = deps?.isDesktop ?? (() => isTauriDesktopRuntime());
  const winLoc = deps?.getWindowLocation ? deps.getWindowLocation() : readDefaultWindowLocation();
  const remoteAccess = state.settings?.remoteAccess;
  const connectionMode = isRemoteActive() || remoteAccess?.connectionMode === 'remote' ? 'remote' : 'local';
  return resolveShareableBaseUrl({
    connectionMode,
    publicBaseUrl: remoteAccess?.publicBaseUrl ?? '',
    daemonBaseUrl: state.daemonBaseUrl,
    windowOrigin: winLoc?.origin ?? null,
    windowPathname: winLoc?.pathname ?? null,
    isDesktopRuntime: isDesktop(),
  });
}

export function installDeepLinkBaseUrlResolver(): void {
  registerDeepLinkBaseUrlResolver(() => resolveDaemonShareableBaseUrl());
}
