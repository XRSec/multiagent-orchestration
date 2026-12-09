/**
 * Purpose: Compact Paseo-style execution device selector pill & popover for HeroComposer toolbar.
 * Context: Allows selecting local or saved remote servers when creating a new conversation; hidden on single-device setups.
 * Exports/Usage: Export HeroDeviceSelector and HeroDeviceSelectorProps from './HeroDeviceSelector.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/serverProfilesStore.ts, ../settings/remote/remoteServersModel.ts.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, Laptop, Server } from 'lucide-react';
import { Badge, showToast } from '../../components/ui/index.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore, type SavedRemoteServerProfile } from '../../store/serverProfilesStore.ts';
import { switchToLocalServer, switchToRemoteServer } from '../settings/remote/remoteServersModel.ts';
import './homePopovers.css';

export interface HeroDeviceSelectorProps {
  readonly initialOpen?: boolean;
}

function useDevicePopoverDismiss(open: boolean, containerRef: RefObject<HTMLDivElement | null>, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, containerRef, onClose]);
}

function DeviceOptionRow({
  isLocal,
  label,
  subtitle,
  isCurrent,
  disabled,
  onSelect,
}: {
  readonly isLocal: boolean;
  readonly label: string;
  readonly subtitle: string;
  readonly isCurrent: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  const Icon = isLocal ? Laptop : Server;
  return (
    <button
      type="button"
      disabled={disabled}
      className={isCurrent ? 'mbot-hero-cwd-option mbot-hero-cwd-option--active' : 'mbot-hero-cwd-option'}
      onClick={onSelect}
    >
      <Icon size={14} className="mbot-hero-cwd-option__icon" aria-hidden="true" />
      <span className="mbot-hero-cwd-option__body">
        <span className="mbot-hero-cwd-option__name">{label}</span>
        <span className="mbot-hero-cwd-option__path">{subtitle}</span>
      </span>
      {isCurrent ? <Check size={14} className="mbot-hero-cwd-option__check" aria-hidden="true" /> : null}
    </button>
  );
}

function DeviceSelectorPopover({
  activeServerId,
  profiles,
  switchingId,
  onSelectLocal,
  onSelectRemote,
}: {
  readonly activeServerId: string;
  readonly profiles: readonly SavedRemoteServerProfile[];
  readonly switchingId: string | null;
  readonly onSelectLocal: () => void;
  readonly onSelectRemote: (profile: SavedRemoteServerProfile) => void;
}) {
  return (
    <div className="mbot-hero-popover mbot-hero-device-popover" role="dialog" aria-label="选择执行设备">
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title">选择执行设备</span>
        <Badge tone="neutral" size="xs" mono>{profiles.length + 1} 台设备</Badge>
      </div>
      <div className="mbot-hero-popover__list">
        <DeviceOptionRow
          isLocal
          label="本机内置 Server"
          subtitle="本机回环直连"
          isCurrent={activeServerId === LOCAL_SERVER_ID}
          disabled={switchingId !== null}
          onSelect={onSelectLocal}
        />
        {profiles.map((profile) => (
          <DeviceOptionRow
            key={profile.id}
            isLocal={false}
            label={profile.name}
            subtitle={profile.url}
            isCurrent={activeServerId === profile.id}
            disabled={switchingId !== null}
            onSelect={() => onSelectRemote(profile)}
          />
        ))}
      </div>
    </div>
  );
}

function useDeviceSwitch(activeServerId: string, onBeforeSwitch: () => void) {
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const switchDevice = async (targetId: string, targetLabel: string, runner: () => Promise<unknown>): Promise<void> => {
    onBeforeSwitch();
    if (targetId === activeServerId || switchingId !== null) return;
    setSwitchingId(targetId);
    try {
      await runner();
      showToast({ kind: 'success', title: `已切换执行设备：${targetLabel}` });
    } catch (err) {
      showToast({ kind: 'error', title: '切换执行设备失败', detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setSwitchingId(null);
    }
  };
  return { switchingId, switchDevice };
}

export function HeroDeviceSelector({ initialOpen = false }: HeroDeviceSelectorProps) {
  const { activeServerId, profiles } = useServerProfilesStore();
  const [open, setOpen] = useState(initialOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  useDevicePopoverDismiss(open, containerRef, () => setOpen(false));
  const { switchingId, switchDevice } = useDeviceSwitch(activeServerId, () => setOpen(false));

  if (profiles.length === 0) return null;

  const activeProfile = activeServerId === LOCAL_SERVER_ID ? null : (profiles.find((p) => p.id === activeServerId) ?? null);
  const pillLabel = activeProfile ? activeProfile.name : '本机';
  const ActiveIcon = activeProfile ? Server : Laptop;

  return (
    <div ref={containerRef} className="mbot-hero-device-slot">
      {open ? (
        <DeviceSelectorPopover
          activeServerId={activeServerId}
          profiles={profiles}
          switchingId={switchingId}
          onSelectLocal={() => void switchDevice(LOCAL_SERVER_ID, '本机内置 Server', () => switchToLocalServer())}
          onSelectRemote={(profile) => void switchDevice(profile.id, profile.name, () => switchToRemoteServer(profile))}
        />
      ) : null}
      <button
        type="button"
        data-testid="hero-device-selector"
        className={`mbot-hero-pill mbot-hero-pill--device${open ? ' mbot-hero-pill--open' : ''}`}
        aria-expanded={open}
        aria-label={`选择执行设备：${pillLabel}`}
        title={`当前执行设备：${activeProfile ? activeProfile.name : '本机内置 Server'}`}
        disabled={switchingId !== null}
        onClick={() => setOpen((prev) => !prev)}
      >
        {switchingId !== null ? <span className="mbot-spinner" aria-hidden="true" /> : <ActiveIcon size={13} aria-hidden="true" />}
        <span className="mbot-hero-pill__label">{pillLabel}</span>
        <ChevronDown size={11} className="mbot-hero-pill__caret" aria-hidden="true" />
      </button>
    </div>
  );
}
