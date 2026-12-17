/**
 * Purpose: Top host-context banner for DaemonSettingsSection showing connected remote host info and a quick link to Settings -> Remote.
 * Context: Keeps DaemonSettingsSection under the 500L line budget while surfacing "切换 / 添加其他主机 ↗" and remote host badges.
 * Exports/Usage: Export DaemonHostBanner from './DaemonHostBanner.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../store/serverProfilesStore.ts.
 */
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Laptop, Server } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore } from '../../store/serverProfilesStore.ts';
import { hasConnectedRemoteHost, isPureRemoteClient, resolveEffectiveRemoteUrl } from '../../utils/clientCapabilities.ts';

function resolveHostDisplayName(profileName: string | undefined, baseUrl: string, fallback: string): string {
  if (profileName?.trim()) return profileName.trim();
  try {
    const parsed = new URL(baseUrl);
    if (parsed.host) return parsed.host;
  } catch {
    // Fall back when URL is empty or relative.
  }
  return fallback;
}

function resolveDaemonBannerMeta(
  params: {
    readonly activeName: string | undefined;
    readonly activeUrl: string | undefined;
    readonly baseUrl: string;
    readonly remoteActive: boolean;
  },
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
) {
  const hostName = resolveHostDisplayName(params.activeName, params.baseUrl, t('daemon.banner.remoteHostFallback'));
  const title = params.remoteActive
    ? t('daemon.banner.remoteTitle', { hostName })
    : t('daemon.banner.localTitle');
  const displayUrl = params.activeUrl || params.baseUrl || '127.0.0.1:4310';
  return { title, displayUrl };
}

export function DaemonHostBanner(props: {
  readonly isRemote?: boolean;
  readonly daemonBaseUrl?: string;
  readonly pureClient?: boolean;
}) {
  const { t } = useTranslation('settings');
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const { activeServerId, profiles } = useServerProfilesStore();
  const activeProfile = activeServerId === LOCAL_SERVER_ID ? null : (profiles.find((p) => p.id === activeServerId) ?? null);
  const rawBaseUrl = props.daemonBaseUrl ?? storeBaseUrl;
  const baseUrl = resolveEffectiveRemoteUrl(rawBaseUrl);
  const pureClient = props.pureClient ?? isPureRemoteClient();
  const remoteActive = props.isRemote ?? (activeProfile !== null || pureClient || hasConnectedRemoteHost({ daemonBaseUrl: rawBaseUrl, connectionStatus, health }));
  const { title, displayUrl } = resolveDaemonBannerMeta(
    { activeName: activeProfile?.name, activeUrl: activeProfile?.url, baseUrl, remoteActive },
    t,
  );

  return (
    <div className="mbot-daemon-host-banner" data-testid="daemon-host-banner">
      <div className="mbot-daemon-host-banner__info">
        <div className="mbot-daemon-host-banner__title-line">
          {remoteActive ? <Server size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />}
          <span className="mbot-daemon-host-banner__title">{title}</span>
          {remoteActive ? <Badge tone="info" size="xs">{t('daemon.banner.remoteBadge')}</Badge> : null}
        </div>
        <span className="mbot-daemon-host-banner__url mbot-daemon-mono" data-testid="daemon-host-url-badge">
          {displayUrl}
        </span>
      </div>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        data-testid="daemon-switch-host-btn"
        onClick={() => daemonStore.setActiveSettingsTab('remote')}
      >
        <span>{t('daemon.banner.switchHostBtn')}</span>
        <ArrowUpRight size={13} aria-hidden="true" />
      </Button>
    </div>
  );
}
