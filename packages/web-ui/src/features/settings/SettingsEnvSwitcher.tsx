/**
 * Purpose: Compact hairline environment switcher rendered at the top of SettingsSidebarNav for multi-device setups.
 * Context: Enables 1-click switching across local and remote servers without leaving the current Settings tab; hidden when single-device.
 * Exports/Usage: Export SettingsEnvSwitcher from './SettingsEnvSwitcher.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/serverProfilesStore.ts, ./remote/remoteServersModel.ts.
 */
import { useState } from 'react';
import { Check, Laptop, Server } from 'lucide-react';
import { showToast } from '../../components/ui/index.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore, type SavedRemoteServerProfile } from '../../store/serverProfilesStore.ts';
import { switchToLocalServer, switchToRemoteServer } from './remote/remoteServersModel.ts';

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
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const handleSwitch = async (targetId: string, label: string, runner: () => Promise<unknown>): Promise<void> => {
    if (targetId === activeServerId || switchingId !== null) return;
    setSwitchingId(targetId);
    try {
      await runner();
      showToast({ kind: 'success', title: `已切换运行环境：${label}` });
    } catch (err) {
      showToast({ kind: 'error', title: '切换运行环境失败', detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setSwitchingId(null);
    }
  };
  return { switchingId, handleSwitch };
}

export function SettingsEnvSwitcher() {
  const { activeServerId, profiles } = useServerProfilesStore();
  const { switchingId, handleSwitch } = useEnvSwitchAction(activeServerId);

  if (profiles.length === 0) return null;

  const activeProfile = activeServerId === LOCAL_SERVER_ID ? null : (profiles.find((p) => p.id === activeServerId) ?? null);
  const activeLabel = activeProfile ? activeProfile.name : '本机内置 Server';

  return (
    <div className="mbot-settings-env" data-testid="settings-env-switcher">
      <div className="mbot-settings-env__head">
        <span className="mbot-settings-env__title">运行环境</span>
        <span className="mbot-settings-env__active">{activeLabel}</span>
      </div>
      <div className="mbot-settings-env__list" role="group" aria-label="快速切换运行环境">
        <EnvSwitcherItem
          isLocal
          label="本机内置 Server"
          isActive={activeServerId === LOCAL_SERVER_ID}
          loading={switchingId === LOCAL_SERVER_ID}
          disabled={switchingId !== null}
          onSelect={() => void handleSwitch(LOCAL_SERVER_ID, '本机内置 Server', () => switchToLocalServer())}
        />
        {profiles.map((profile: SavedRemoteServerProfile) => (
          <EnvSwitcherItem
            key={profile.id}
            isLocal={false}
            label={profile.name}
            isActive={activeServerId === profile.id}
            loading={switchingId === profile.id}
            disabled={switchingId !== null}
            onSelect={() => void handleSwitch(profile.id, profile.name, () => switchToRemoteServer(profile))}
          />
        ))}
      </div>
    </div>
  );
}
