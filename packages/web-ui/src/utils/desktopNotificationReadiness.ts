/**
 * Purpose: Profile, daemon URL, and client readiness checks for desktop native notification activation.
 * Context: Prevents premature consumption of pending/warm activations during profile swaps until authorized daemon URL/profile/client match.
 * Exports/Usage: Export isAuthorizedProfileBootstrapReady, isDesktopNotificationActivationReady, and readiness types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../store/daemonState.ts, ../store/serverProfilesStore.ts.
 */
import type { DaemonState } from '../store/daemonState.ts';
import {
  LOCAL_SERVER_ID,
  normalizeServerUrl,
  type ServerProfilesState,
} from '../store/serverProfilesStore.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface DesktopReadinessProfileStore {
  getState(): ServerProfilesState;
  subscribe(listener: () => void): () => void;
}

export interface DesktopNotificationReadinessContext {
  readonly state: Pick<DaemonState, 'health' | 'connectionStatus'> & { readonly daemonBaseUrl?: string };
  readonly clientBaseUrl?: string | null;
  readonly activeProfileId: string;
  readonly profilesState?: ServerProfilesState;
  readonly enforceProfileRecord?: boolean;
  readonly expectedBaseUrl?: string | null;
}

interface NormalizedEndpointUrls {
  readonly hasDaemonUrl: boolean;
  readonly hasClientUrl: boolean;
  readonly daemonUrl: string;
  readonly clientUrl: string;
  readonly effectiveUrl: string;
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function normalizeUrlField(raw: unknown): { readonly present: boolean; readonly url: string } {
  if (typeof raw !== 'string') return { present: false, url: '' };
  return { present: true, url: normalizeServerUrl(raw) };
}

function normalizeEndpointUrls(ctx: DesktopNotificationReadinessContext): NormalizedEndpointUrls | null {
  const daemon = normalizeUrlField(ctx.state.daemonBaseUrl);
  const client = normalizeUrlField(ctx.clientBaseUrl);
  if ((daemon.present && !daemon.url) || (client.present && !client.url)) return null;
  if (daemon.present && client.present && daemon.url !== client.url) return null;
  return {
    hasDaemonUrl: daemon.present,
    hasClientUrl: client.present,
    daemonUrl: daemon.url,
    clientUrl: client.url,
    effectiveUrl: daemon.url || client.url,
  };
}

function matchesExpectedUrl(urls: NormalizedEndpointUrls, expectedUrl: string): boolean {
  if (!expectedUrl) return false;
  if (urls.hasDaemonUrl && urls.daemonUrl !== expectedUrl) return false;
  return !urls.hasClientUrl || urls.clientUrl === expectedUrl;
}

function matchesLocalProfile(
  urls: NormalizedEndpointUrls,
  ctx: DesktopNotificationReadinessContext,
): boolean {
  if (ctx.enforceProfileRecord && ctx.profilesState && ctx.profilesState.activeServerId !== LOCAL_SERVER_ID) {
    return false;
  }
  if (!urls.effectiveUrl) return true;
  if (!isLoopbackHttpUrl(urls.effectiveUrl)) return false;
  const profiles = ctx.profilesState?.profiles ?? [];
  return !profiles.some((p) => normalizeServerUrl(p.url) === urls.effectiveUrl);
}

function matchesRemoteProfile(
  activeProfileId: string,
  urls: NormalizedEndpointUrls,
  ctx: DesktopNotificationReadinessContext,
): boolean {
  const matched = ctx.profilesState?.profiles.find((p) => p.id === activeProfileId);
  if (!matched) return !ctx.enforceProfileRecord;
  return matchesExpectedUrl(urls, normalizeServerUrl(matched.url));
}

export function isAuthorizedProfileBootstrapReady(state: Pick<DaemonState, 'health' | 'connectionStatus'>): boolean {
  return state.health !== null && state.connectionStatus === 'connected';
}

export function isDesktopNotificationActivationReady(ctx: DesktopNotificationReadinessContext): boolean {
  if (!isAuthorizedProfileBootstrapReady(ctx.state)) return false;
  const urls = normalizeEndpointUrls(ctx);
  if (!urls) return false;
  if (ctx.expectedBaseUrl !== undefined && ctx.expectedBaseUrl !== null) {
    if (!matchesExpectedUrl(urls, normalizeServerUrl(ctx.expectedBaseUrl))) return false;
  }
  const activeProfileId = ctx.activeProfileId.trim();
  if (!activeProfileId) return false;
  return activeProfileId === LOCAL_SERVER_ID
    ? matchesLocalProfile(urls, ctx)
    : matchesRemoteProfile(activeProfileId, urls, ctx);
}
