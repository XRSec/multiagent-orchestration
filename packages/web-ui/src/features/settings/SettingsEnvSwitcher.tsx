/**
 * Purpose: Compact hairline environment switcher rendered at the top of SettingsSidebarNav for multi-device setups.
 * Context: Enables 1-click switching across local and remote servers; hides local server and redundant "+ 添加主机" when already connected via same-origin URL.
 * Exports/Usage: Export SettingsEnvSwitcher from './SettingsEnvSwitcher.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/serverProfilesStore.ts, ../../store/daemonStore.ts, ../../utils/clientCapabilities.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Laptop, Plus, Server } from 'lucide-react';
import { Badge, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore, type SavedRemoteServerProfile } from '../../store/serverProfilesStore.ts';
import {
  hasConnectedRemoteHost,
  isPureRemoteClient,
  isSameOriginRemoteConnection,
  resolveEffectiveRemoteUrl,
} from '../../utils/clientCapabilities.ts';
import { resolveCurrentDeviceRole, type RemoteDeviceRole } from './remote/remoteAccessModel.ts';
import { switchToLocalServer, switchToRemoteServer } from './remote/remoteServersModel.ts';

function extractHostLabel(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function resolveEnvRoleBadge(
  role: RemoteDeviceRole,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): { readonly tone: BadgeTone; readonly label: string } {
  if (role === 'local_host') return { tone: 'ok', label: t('view.envSwitcher.roleHost') };
  if (role === 'remote_client') return { tone: 'info', label: t('view.envSwitcher.roleClient') };
  if (role === 'pure_client_connected') return { tone: 'accent', label: t('view.envSwitcher.rolePureConnected') };
  return { tone: 'warn', label: t('view.envSwitcher.rolePureOffline') };
}

function resolveEnvActiveLabel(
  params: {
    readonly activeProfile: SavedRemoteServerProfile | null;
    readonly isPureClient: boolean;
    readonly sameOriginConnected: boolean;
    readonly daemonBaseUrl: string;
  },
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (params.activeProfile) return params.activeProfile.name;
  if (params.sameOriginConnected) {
    const effective = resolveEffectiveRemoteUrl(params.daemonBaseUrl);
    if (effective) return extractHostLabel(effective);
  }
  return params.isPureClient ? t('view.envSwitcher.unconnectedHost') : t('view.envSwitcher.localBuiltInServer');
}

function EnvSwitcherItem({
  isLocal,
  label,
  isActive,
  loading,
  disabled,
  onSelect,
}: {
  readonly isLocal: boolean;
  readonly label: string;
  readonly isActive: boolean;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  const Icon = isLocal ? Laptop : Server;
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={isActive}
      className={`mbot-settings-env__item${isActive ? ' mbot-settings-env__item--active' : ''}`}
      onClick={onSelect}
    >
      {loading ? <span className="mbot-spinner" aria-hidden="true" /> : <Icon size={13} aria-hidden="true" />}
      <span className="mbot-settings-env__name">{label}</span>
      {isActive ? <Check size={13} className="mbot-settings-env__check" aria-hidden="true" /> : null}
    </button>
  );
}

function useEnvSwitchAction(activeServerId: string) {
  const { t } = useTranslation('settings');
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const handleSwitch = async (targetId: string, label: string, runner: () => Promise<unknown>): Promise<void> => {
    if (targetId === activeServerId || switchingId !== null) return;
    setSwitchingId(targetId);
    try {
      await runner();
      showToast({ kind: 'success', title: t('view.envSwitcher.switchedToast', { label }) });
    } catch (err) {
      showToast({ kind: 'error', title: t('view.envSwitcher.switchFailedToast'), detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setSwitchingId(null);
    }
  };
  return { switchingId, handleSwitch };
}

function EmptyPureClientEnvPrompt() {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-settings-env" data-testid="settings-env-switcher">
      <button
        type="button"
        className="mbot-settings-env__item"
        data-testid="env-switcher-add-host-btn"
        onClick={() => daemonStore.setActiveSettingsTab('remote')}
      >
        <Plus size={13} aria-hidden="true" />
        <span className="mbot-settings-env__name">{t('view.envSwitcher.addHostBtn')}</span>
      </button>
    </div>
  );
}

function EnvSwitcherList(props: {
  readonly isPureClient: boolean;
  readonly activeServerId: string;
  readonly switchingId: string | null;
  readonly profiles: readonly SavedRemoteServerProfile[];
  readonly onSwitch: (targetId: string, label: string, runner: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const localLabel = t('view.envSwitcher.localBuiltInServer');
  return (
    <div className="mbot-settings-env__list" role="group" aria-label={t('view.envSwitcher.listAriaLabel')}>
      {!props.isPureClient ? (
        <EnvSwitcherItem
          isLocal
          label={localLabel}
          isActive={props.activeServerId === LOCAL_SERVER_ID}
          loading={props.switchingId === LOCAL_SERVER_ID}
          disabled={props.switchingId !== null}
          onSelect={() => void props.onSwitch(LOCAL_SERVER_ID, localLabel, () => switchToLocalServer())}
        />
      ) : null}
      {props.profiles.map((profile: SavedRemoteServerProfile) => (
        <EnvSwitcherItem
          key={profile.id}
          isLocal={false}
          label={profile.name}
          isActive={props.activeServerId === profile.id}
          loading={props.switchingId === profile.id}
          disabled={props.switchingId !== null}
          onSelect={() => void props.onSwitch(profile.id, profile.name, () => switchToRemoteServer(profile))}
        />
      ))}
    </div>
  );
}

function EnvSwitcherHeader(props: { readonly role: RemoteDeviceRole; readonly activeLabel: string }) {
  const { t } = useTranslation('settings');
  const roleBadge = resolveEnvRoleBadge(props.role, t);
  return (
    <>
      <div className="mbot-settings-env__head">
        <span className="mbot-settings-env__title">{t('view.envSwitcher.title')}</span>
        <Badge tone={roleBadge.tone} size="xs" data-testid="settings-env-role-badge">
          {roleBadge.label}
        </Badge>
      </div>
      <div className="mbot-settings-env__head">
        <span className="mbot-settings-env__active" data-testid="settings-env-active-host" title={props.activeLabel}>
          {props.activeLabel}
        </span>
      </div>
    </>
  );
}

function resolveSwitcherRoleState(
  params: {
    readonly isPureClient: boolean;
    readonly activeServerId: string;
    readonly profiles: readonly SavedRemoteServerProfile[];
    readonly daemonBaseUrl: string;
    readonly sameOriginConnected: boolean;
  },
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
) {
  const activeProfile =
    params.activeServerId === LOCAL_SERVER_ID ? null : (params.profiles.find((p) => p.id === params.activeServerId) ?? null);
  const activeLabel = resolveEnvActiveLabel(
    {
      activeProfile,
      isPureClient: params.isPureClient,
      sameOriginConnected: params.sameOriginConnected,
      daemonBaseUrl: params.daemonBaseUrl,
    },
    t,
  );
  const roleInfo = resolveCurrentDeviceRole({
    canHostLocal: !params.isPureClient,
    activeServerId: params.activeServerId,
    daemonBaseUrl: resolveEffectiveRemoteUrl(params.daemonBaseUrl),
    activeServerName: activeProfile?.name,
    isConnectedRemote: params.isPureClient ? params.sameOriginConnected || activeProfile !== null : undefined,
  });
  return { activeLabel, role: roleInfo.role };
}

export function SettingsEnvSwitcher(props: { readonly pureClient?: boolean }) {
  const { t } = useTranslation('settings');
  const isPureClient = props.pureClient ?? isPureRemoteClient();
  const { activeServerId, profiles } = useServerProfilesStore();
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const { switchingId, handleSwitch } = useEnvSwitchAction(activeServerId);
  const sameOriginConnected =
    isPureClient &&
    isSameOriginRemoteConnection(daemonBaseUrl) &&
    hasConnectedRemoteHost({ daemonBaseUrl, connectionStatus, health });

  if (profiles.length === 0) {
    return isPureClient && !sameOriginConnected ? <EmptyPureClientEnvPrompt /> : null;
  }

  const { activeLabel, role } = resolveSwitcherRoleState(
    { isPureClient, activeServerId, profiles, daemonBaseUrl, sameOriginConnected },
    t,
  );

  return (
    <div className="mbot-settings-env" data-testid="settings-env-switcher">
      <EnvSwitcherHeader role={role} activeLabel={activeLabel} />
      <EnvSwitcherList
        isPureClient={isPureClient}
        activeServerId={activeServerId}
        switchingId={switchingId}
        profiles={profiles}
        onSwitch={handleSwitch}
      />
    </div>
  );
}
