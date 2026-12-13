/**
 * Purpose: Presentational banner, server row, collapsible host bar, and Android live-UI controls for RemoteServersPanel.
 * Context: Extracted from RemoteServersPanel.tsx to keep every module <= 450 lines and every function <= 50 lines.
 * Exports/Usage: Export ActiveServerBanner, LocalServerRow, SavedServerRow, CollapsibleAddHostBar, and AndroidLiveUiControls.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../utils/androidShellBridge.ts.
 */
import { ArrowRightLeft, BookmarkPlus, ExternalLink, Laptop, Pencil, PlugZap, Plus, RefreshCw, RotateCcw, Server, Trash2 } from 'lucide-react';
import { Badge, Button } from '../../../components/ui/index.ts';
import { LOCAL_SERVER_ID, type SavedRemoteServerProfile } from '../../../store/serverProfilesStore.ts';
import type { ConnectionStatus } from '../../../types/index.ts';
import { openAndroidHostSwitcher, reloadAndroidLiveUi } from '../../../utils/androidShellBridge.ts';
import {
  classifyRttLatency,
  describeRemoteConnectionPath,
  type RemoteConnectionPathInfo,
  type RemoteServerProbeResult,
} from './remoteServersModel.ts';

function resolvePathBadgeTone(kind: RemoteConnectionPathInfo['kind']): 'neutral' | 'info' | 'accent' | 'outline' {
  if (kind === 'tailscale') return 'info';
  if (kind === 'lan') return 'accent';
  if (kind === 'local') return 'neutral';
  return 'outline';
}

function ConnectionPathAndRttBadges(props: {
  readonly url: string;
  readonly latencyMs?: number | null;
  readonly pathTestId: string;
  readonly rttTestId: string;
}) {
  const pathInfo = props.url ? describeRemoteConnectionPath(props.url) : null;
  const hasLatency = typeof props.latencyMs === 'number' && Number.isFinite(props.latencyMs);
  const rtt = hasLatency ? classifyRttLatency(props.latencyMs as number) : null;
  return (
    <>
      {pathInfo ? <Badge tone={resolvePathBadgeTone(pathInfo.kind)} size="xs" data-testid={props.pathTestId}>{pathInfo.label}</Badge> : null}
      {rtt ? <Badge tone={rtt.tone} size="xs" mono data-testid={props.rttTestId}>{rtt.label}</Badge> : null}
    </>
  );
}

function resolveBannerPill(status: ConnectionStatus): { label: string; tone: 'ok' | 'warn' | 'danger' } {
  if (status === 'connected') return { label: '在线', tone: 'ok' };
  if (status === 'offline') return { label: '离线', tone: 'danger' };
  return { label: '连接中', tone: 'warn' };
}

function resolveBannerDisplay(params: {
  readonly activeProfile: SavedRemoteServerProfile | null;
  readonly pureClient: boolean;
  readonly connectedRemote: boolean;
  readonly sameOriginConnected: boolean;
  readonly effectiveBaseUrl: string;
  readonly connectionStatus: ConnectionStatus;
}) {
  if (params.activeProfile) {
    return {
      isRemote: true,
      title: `远程服务器 · ${params.activeProfile.name}`,
      sub: `当前连接地址：${params.activeProfile.url}${params.pureClient ? '' : '（服务端独立常驻，可随时一键切回本机）'}`,
      pill: resolveBannerPill(params.connectionStatus),
    };
  }
  if (params.pureClient && params.connectedRemote) {
    return {
      isRemote: true,
      title: params.sameOriginConnected ? '当前访问主机（同源直连）' : '已连接远端主机',
      sub: `当前连接地址：${params.effectiveBaseUrl}`,
      pill: resolveBannerPill(params.connectionStatus),
    };
  }
  if (params.pureClient) {
    return {
      isRemote: false,
      title: '尚未连接主机',
      sub: '请粘贴 5 分钟免密授权链接或输入主机 HTTP 地址与密码以连接远端服务',
      pill: { label: '未连接', tone: 'warn' as const },
    };
  }
  return {
    isRemote: false,
    title: '本机内置 Server',
    sub: '当前连接本机内置 Daemon，可添加并切换至局域网 / Tailscale / 公网 HTTP 服务器',
    pill: resolveBannerPill(params.connectionStatus),
  };
}

export function ActiveServerBanner(props: {
  readonly activeProfile: SavedRemoteServerProfile | null;
  readonly pureClient: boolean;
  readonly connectedRemote: boolean;
  readonly sameOriginConnected: boolean;
  readonly canQuickSaveCurrent: boolean;
  readonly effectiveBaseUrl: string;
  readonly connectionStatus: ConnectionStatus;
  readonly switchingId: string | null;
  readonly probeLatencyMs?: number;
  readonly onSwitchLocal: () => void;
  readonly onSaveCurrentOrigin: () => void;
}) {
  const view = resolveBannerDisplay(props);
  const showSwitchBack = !props.pureClient && props.activeProfile !== null;
  const bannerTargetUrl = view.isRemote
    ? (props.activeProfile?.url ?? props.effectiveBaseUrl)
    : (props.pureClient ? '' : (props.effectiveBaseUrl || 'http://127.0.0.1'));
  return (
    <div className="mbot-remote-row mbot-remote-banner" data-testid="remote-active-connection-banner">
      <div className="mbot-remote-row__main">
        <div className="mbot-remote-row__title-line">
          {view.isRemote ? <Server size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />}
          <span className="mbot-remote-row__title">{view.title}</span>
          <Badge tone={view.pill.tone} size="xs">{view.pill.label}</Badge>
          <ConnectionPathAndRttBadges
            url={bannerTargetUrl}
            latencyMs={props.probeLatencyMs}
            pathTestId="banner-connection-path"
            rttTestId="banner-rtt-badge"
          />
        </div>
        <span className="mbot-remote-row__sub">{view.sub}</span>
      </div>
      {showSwitchBack ? (
        <div className="mbot-remote-row__right">
          <Button type="button" variant="secondary" size="sm" loading={props.switchingId === LOCAL_SERVER_ID} disabled={props.switchingId !== null} data-testid="switch-to-local-banner-btn" onClick={props.onSwitchLocal}>
            <RotateCcw size={13} aria-hidden="true" /><span>切换回本机内置 Server</span>
          </Button>
        </div>
      ) : props.canQuickSaveCurrent ? (
        <div className="mbot-remote-row__right">
          <Button type="button" variant="secondary" size="sm" data-testid="save-current-origin-host-btn" onClick={props.onSaveCurrentOrigin}>
            <BookmarkPlus size={13} aria-hidden="true" /><span>保存当前主机</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function LocalServerRow(props: { readonly isLocalActive: boolean; readonly switchingId: string | null; readonly onSwitchLocal: () => void }) {
  return (
    <div className="mbot-remote-row" data-testid="server-row-local">
      <div className="mbot-remote-row__main">
        <div className="mbot-remote-row__title-line">
          <span className="mbot-remote-row__title">本机内置 Server</span>
          {props.isLocalActive ? <Badge tone="ok" size="xs">当前连接</Badge> : null}
        </div>
        <span className="mbot-remote-row__sub">本机回环直连，桌面端启动时自动管理本地进程</span>
      </div>
      <div className="mbot-remote-row__right">
        {!props.isLocalActive ? (
          <Button type="button" variant="secondary" size="xs" loading={props.switchingId === LOCAL_SERVER_ID} disabled={props.switchingId !== null} data-testid="switch-to-local-btn" onClick={props.onSwitchLocal}>
            <span>切换至此</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function SavedServerRowActions(props: {
  readonly profileId: string;
  readonly isActive: boolean;
  readonly testing: boolean;
  readonly switching: boolean;
  readonly anySwitching: boolean;
  readonly onTest: () => void;
  readonly onSwitch: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  return (
    <div className="mbot-remote-server-actions">
      <Button type="button" variant="secondary" size="xs" loading={props.testing} disabled={props.anySwitching} data-testid={`test-server-${props.profileId}`} onClick={props.onTest}>
        <PlugZap size={12} aria-hidden="true" /><span>测试连接</span>
      </Button>
      {!props.isActive ? (
        <Button type="button" variant="cta" size="xs" loading={props.switching} disabled={props.anySwitching} data-testid={`switch-server-${props.profileId}`} onClick={props.onSwitch}>
          <ArrowRightLeft size={12} aria-hidden="true" /><span>切换连接</span>
        </Button>
      ) : null}
      <Button type="button" variant="ghost" size="xs" disabled={props.anySwitching} data-testid={`edit-server-${props.profileId}`} onClick={props.onEdit}>
        <Pencil size={12} aria-hidden="true" /><span>编辑</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={props.anySwitching} data-testid={`delete-server-${props.profileId}`} onClick={props.onDelete}>
        <Trash2 size={12} aria-hidden="true" /><span>删除</span>
      </Button>
    </div>
  );
}

export function SavedServerRow(props: {
  readonly profile: SavedRemoteServerProfile;
  readonly isActive: boolean;
  readonly testingId: string | null;
  readonly switchingId: string | null;
  readonly probeResult?: RemoteServerProbeResult | null;
  readonly probe?: RemoteServerProbeResult | null;
  readonly onTest: () => void;
  readonly onSwitch: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const { profile } = props;
  const effectiveProbe = props.probeResult ?? props.probe ?? null;
  const probeLatencyMs = effectiveProbe && (effectiveProbe.ok || effectiveProbe.latencyMs > 0) ? effectiveProbe.latencyMs : null;
  return (
    <div className="mbot-remote-row mbot-remote-row--column" data-testid={`server-row-${profile.id}`}>
      <div className="mbot-remote-server-top">
        <div className="mbot-remote-row__main">
          <div className="mbot-remote-row__title-line">
            <span className="mbot-remote-row__title">{profile.name}</span>
            {props.isActive ? <Badge tone="ok" size="xs">当前连接</Badge> : null}
            <Badge tone="neutral" size="xs">{profile.password ? '已设密码' : '无密码'}</Badge>
            <ConnectionPathAndRttBadges
              url={profile.url}
              latencyMs={probeLatencyMs}
              pathTestId={`server-path-${profile.id}`}
              rttTestId={`server-rtt-${profile.id}`}
            />
          </div>
          <span className="mbot-remote-row__sub mbot-remote-mono">{profile.url}</span>
        </div>
        <SavedServerRowActions
          profileId={profile.id} isActive={props.isActive}
          testing={props.testingId === profile.id} switching={props.switchingId === profile.id}
          anySwitching={props.switchingId !== null}
          onTest={props.onTest} onSwitch={props.onSwitch} onEdit={props.onEdit} onDelete={props.onDelete}
        />
      </div>
      {effectiveProbe ? (
        <div className={effectiveProbe.ok ? 'mbot-remote-feedback' : 'mbot-remote-error'} role="status" data-testid={`probe-result-${profile.id}`}>
          {effectiveProbe.message}
        </div>
      ) : null}
    </div>
  );
}

export function CollapsibleAddHostBar(props: { readonly onExpand: () => void }) {
  return (
    <div className="mbot-remote-row" data-testid="remote-add-other-host-bar">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">需要切换或管理其他 MBot 主机？</span>
        <span className="mbot-remote-row__sub">展开表单可粘贴 5 分钟免密授权链接或添加其他主机地址</span>
      </div>
      <div className="mbot-remote-row__right">
        <Button type="button" variant="secondary" size="xs" data-testid="toggle-add-other-host-btn" onClick={props.onExpand}>
          <Plus size={12} aria-hidden="true" /><span>添加 / 连接其他主机</span>
        </Button>
      </div>
    </div>
  );
}

export function AndroidLiveUiControls(props: {
  readonly shellMode: 'live-remote' | 'bundled';
  readonly targetLiveUrl: string | null;
  readonly offlineUrl: string | null;
  readonly handingOff: boolean;
  readonly onOpenLiveUi: () => void;
}) {
  const isLive = props.shellMode === 'live-remote';
  return (
    <div className="mbot-remote-row mbot-remote-row--column mbot-remote-banner" data-testid="android-live-ui-controls">
      <div className="mbot-remote-server-top">
        <div className="mbot-remote-row__main">
          <div className="mbot-remote-row__title-line">
            <span className="mbot-remote-row__title">Android 实时界面壳</span>
            <Badge tone={isLive ? 'ok' : 'warn'} size="xs">{isLive ? '直连主机实时 UI' : '本地壳兜底模式'}</Badge>
          </div>
          <span className="mbot-remote-row__sub">
            {isLive ? '当前直接加载主机实时 Web UI，更新主机前端后可一键刷新拉取最新界面。' : '当前使用 APK 内置壳界面，可直连主机实时 Web UI 或切换其他主机。'}
          </span>
        </div>
        <div className="mbot-remote-server-actions">
          <Button type="button" variant="secondary" size="xs" data-testid="android-reload-live-ui-btn" onClick={() => { reloadAndroidLiveUi(); }}>
            <RefreshCw size={12} aria-hidden="true" /><span>刷新界面（拉取主机最新 UI）</span>
          </Button>
          {!isLive && props.targetLiveUrl ? (
            <Button type="button" variant="cta" size="xs" loading={props.handingOff} data-testid="android-open-live-ui-btn" onClick={props.onOpenLiveUi}>
              <ExternalLink size={12} aria-hidden="true" /><span>直连主机实时 UI</span>
            </Button>
          ) : null}
          <Button type="button" variant="secondary" size="xs" data-testid="android-switch-host-btn" onClick={() => { openAndroidHostSwitcher(); }}>
            <ArrowRightLeft size={12} aria-hidden="true" /><span>切换其他主机</span>
          </Button>
        </div>
      </div>
      {props.offlineUrl ? (
        <div className="mbot-remote-error" role="status" data-testid="android-offline-notice">
          无法连接到上次主机（{props.offlineUrl}），已切回本地主机切换器。
        </div>
      ) : null}
    </div>
  );
}
