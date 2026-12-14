/**
 * Purpose: Dedicated Settings tab「远程访问」splitting current-device role overview, Client server switcher, and Server exposure/auth config.
 * Context: Mounted inside SettingsView when activeTab === 'remote'; guards local Tauri daemon port/restart calls when connected to a remote host.
 * Exports/Usage: Export RemoteAccessSettingsSection, persistNetworkSettings, resolveNextBaseUrl, and syncDesktopAndRestartDaemon.
 * Prerequisites: React 19, ../../../api/remoteAuthClient.ts, ../../../api/runtimeControlClient.ts, ../../../store/daemonStore.ts, ../../../utils/desktopBridge.ts.
 */
import { useEffect, useState } from 'react';
import { createRemotePairCode, listRemoteAuthSessions, revokeRemoteAuthSession } from '../../../api/remoteAuthClient.ts';
import { requestRestartDaemon, waitForDaemonHealthRecovery } from '../../../api/runtimeControlClient.ts';
import { SegmentedControl, showToast, type SegmentedOption } from '../../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore } from '../../../store/serverProfilesStore.ts';
import {
  normalizeAllowedDomainInput,
  type RemoteAuthSessionSummary,
  type RemoteBindHost,
  type RemotePairCodeResponse,
} from '../../../types/index.ts';
import { canHostLocalDaemon, hasConnectedRemoteHost, resolveEffectiveRemoteUrl } from '../../../utils/clientCapabilities.ts';
import { copyTextToClipboard } from '../../../utils/clipboard.ts';
import { isTauriDesktopRuntime, openExternalUrl, restartDaemon, setDaemonPort } from '../../../utils/desktopBridge.ts';
import { RemoteAuthPanel } from './RemoteAuthPanel.tsx';
import { RemoteNetworkPanel } from './RemoteNetworkPanel.tsx';
import {
  RemoteRoleOverviewHeader,
  RemoteServerDisconnectedEmptyState,
  ServerConfigTargetBar,
} from './RemoteRoleOverviewHeader.tsx';
import { RemoteServersPanel } from './RemoteServersPanel.tsx';
import {
  generateStrongRemotePassword,
  isConnectedToRemoteHost,
  resolveCurrentDeviceRole,
  resolveDefaultRemoteTab,
  shouldMutateLocalDesktopDaemon,
  validateNetworkForm,
  type NetworkPersistDeps,
  type RemoteSettingsTab,
  type ValidatedNetworkPatch,
} from './remoteAccessModel.ts';
import { switchToLocalServer } from './remoteServersModel.ts';
import './remoteAccess.css';

export type { NetworkPersistDeps, ValidatedNetworkPatch };

const REMOTE_TAB_OPTIONS: readonly SegmentedOption<RemoteSettingsTab>[] = [
  { value: 'client', label: '客户端：连接远端主机' },
  { value: 'server', label: '服务端：对外提供远程访问' },
];

export async function resolveNextBaseUrl(
  oldBaseUrl: string,
  newPort: number,
  portChanged: boolean,
  options?: {
    readonly activeServerId?: string | null;
    readonly isDesktopRuntime?: boolean;
    readonly setLocalDaemonPort?: NetworkPersistDeps['setLocalDaemonPort'];
  },
): Promise<string> {
  if (!portChanged) return oldBaseUrl;
  const isDesktopRuntime = options?.isDesktopRuntime ?? isTauriDesktopRuntime();
  if (shouldMutateLocalDesktopDaemon({ isDesktopRuntime, daemonBaseUrl: oldBaseUrl, activeServerId: options?.activeServerId })) {
    const updated = await (options?.setLocalDaemonPort ?? setDaemonPort)(newPort);
    return updated?.daemonUrl ?? oldBaseUrl;
  }
  if (!isConnectedToRemoteHost(oldBaseUrl, options?.activeServerId) && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(oldBaseUrl)) {
    const parsed = new URL(oldBaseUrl);
    parsed.port = String(newPort);
    return parsed.origin;
  }
  return oldBaseUrl;
}

function resolvePersistDeps(deps?: NetworkPersistDeps) {
  return {
    isDesktopRuntime: deps?.isDesktopRuntime ?? isTauriDesktopRuntime(),
    setLocalDaemonPort: deps?.setLocalDaemonPort ?? setDaemonPort,
    restartLocalDaemon: deps?.restartLocalDaemon ?? restartDaemon,
    requestRestartRemoteDaemon: deps?.requestRestartRemoteDaemon ?? requestRestartDaemon,
    waitForRecovery: deps?.waitForRecovery ?? waitForDaemonHealthRecovery,
    saveSettings: deps?.saveSettings ?? ((body: { remoteAccess: ValidatedNetworkPatch }) => daemonStore.saveSettings(body)),
    setDaemonBaseUrl: deps?.setDaemonBaseUrl ?? ((url: string) => daemonStore.setDaemonBaseUrl(url)),
    bootstrap: deps?.bootstrap ?? (() => daemonStore.bootstrap()),
  };
}

function formatRestartFeedback(
  isRemoteTarget: boolean,
  newPort: number,
  recovered: { daemonPid?: number | null } | null,
): string {
  const hostPrefix = isRemoteTarget ? '远端 ' : '';
  if (!recovered) return `已保存并触发${hostPrefix}Daemon 重启（目标端口 ${newPort}）。`;
  return `已保存并重启${hostPrefix}Daemon（端口 ${newPort}，PID ${recovered.daemonPid ?? '-'}）。`;
}

export async function syncDesktopAndRestartDaemon(
  params: {
    oldBaseUrl: string;
    newPort: number;
    portChanged: boolean;
    previousPid: number | null;
    activeServerId?: string | null;
  },
  deps?: NetworkPersistDeps,
): Promise<string> {
  const resolved = resolvePersistDeps(deps);
  const allowLocalMutation = shouldMutateLocalDesktopDaemon({
    isDesktopRuntime: resolved.isDesktopRuntime,
    daemonBaseUrl: params.oldBaseUrl,
    activeServerId: params.activeServerId,
  });
  const isRemoteTarget = isConnectedToRemoteHost(params.oldBaseUrl, params.activeServerId);
  const targetBaseUrl = await resolveNextBaseUrl(params.oldBaseUrl, params.newPort, params.portChanged, {
    activeServerId: params.activeServerId,
    isDesktopRuntime: resolved.isDesktopRuntime,
    setLocalDaemonPort: resolved.setLocalDaemonPort,
  });
  try {
    await resolved.requestRestartRemoteDaemon(params.oldBaseUrl);
  } catch (err) {
    if (!allowLocalMutation || !(await resolved.restartLocalDaemon())) throw err;
  }
  if (!isRemoteTarget && targetBaseUrl !== params.oldBaseUrl) {
    await resolved.setDaemonBaseUrl(targetBaseUrl);
  }
  const recovered = await resolved.waitForRecovery(targetBaseUrl, { previousPid: params.previousPid });
  await resolved.bootstrap();
  return formatRestartFeedback(isRemoteTarget, params.newPort, recovered);
}

export async function persistNetworkSettings(
  params: {
    patch: ValidatedNetworkPatch;
    previousPort: number;
    daemonBaseUrl: string;
    daemonPid: number | null;
    shouldRestart: boolean;
    activeServerId?: string | null;
  },
  deps?: NetworkPersistDeps,
): Promise<string> {
  const resolved = resolvePersistDeps(deps);
  const portChanged = params.patch.listenPort !== params.previousPort;
  await resolved.saveSettings({ remoteAccess: params.patch });
  const allowLocalMutation = shouldMutateLocalDesktopDaemon({
    isDesktopRuntime: resolved.isDesktopRuntime,
    daemonBaseUrl: params.daemonBaseUrl,
    activeServerId: params.activeServerId,
  });
  if (allowLocalMutation && portChanged && !params.shouldRestart) {
    await resolved.setLocalDaemonPort(params.patch.listenPort);
  }
  if (!params.shouldRestart) {
    return portChanged ? '监听设置已保存，重启 Daemon 后新端口生效。' : '反代域名与访问地址已保存并立即生效。';
  }
  return syncDesktopAndRestartDaemon(
    {
      oldBaseUrl: params.daemonBaseUrl,
      newPort: params.patch.listenPort,
      portChanged,
      previousPid: params.daemonPid,
      activeServerId: params.activeServerId,
    },
    deps,
  );
}

function triggerClipboardToast(text: string, title: string, setCopied: (next: boolean) => void): void {
  if (!text) return;
  void copyTextToClipboard(text).then((ok) => {
    if (!ok) return;
    setCopied(true);
    showToast({ kind: 'success', title });
    setTimeout(() => setCopied(false), 1800);
  });
}

function useRemoteNetworkDraft(activeServerId: string) {
  const remote = useDaemonStore((s) => s.settings.remoteAccess);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const daemonPid = useDaemonStore((s) => s.health?.daemonPid ?? null);
  const [portInput, setPortInput] = useState(String(remote.listenPort));
  const [bindHost, setBindHost] = useState<RemoteBindHost>(remote.bindHost);
  const [allowedDomains, setAllowedDomains] = useState<string[]>([...remote.allowedDomains]);
  const [domainDraft, setDomainDraft] = useState('');
  const [publicBaseUrl, setPublicBaseUrl] = useState(remote.publicBaseUrl);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [busyMode, setBusyMode] = useState<'idle' | 'saving' | 'restarting'>('idle');
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [networkFeedback, setNetworkFeedback] = useState<string | null>(null);

  useEffect(() => {
    setPortInput(String(remote.listenPort)); setBindHost(remote.bindHost);
    setAllowedDomains([...remote.allowedDomains]); setPublicBaseUrl(remote.publicBaseUrl);
  }, [remote.listenPort, remote.bindHost, remote.publicBaseUrl, remote.allowedDomains.join(',')]);

  const handleAddDomain = () => {
    const normalized = normalizeAllowedDomainInput(domainDraft);
    if (!normalized) { setNetworkError('请输入有效域名或通配符（例如 mbot.example.com 或 *.example.com）。'); return; }
    setNetworkError(null);
    if (!allowedDomains.includes(normalized)) setAllowedDomains((prev) => [...prev, normalized]);
    setDomainDraft('');
  };

  const handleSaveNetwork = async (shouldRestart: boolean): Promise<void> => {
    const checked = validateNetworkForm(portInput, bindHost, allowedDomains, publicBaseUrl);
    if (!checked.ok) { setNetworkError(checked.error); return; }
    setNetworkError(null); setNetworkFeedback(null); setBusyMode(shouldRestart ? 'restarting' : 'saving');
    try {
      const feedback = await persistNetworkSettings({
        patch: checked.patch, previousPort: remote.listenPort, daemonBaseUrl, daemonPid, shouldRestart, activeServerId,
      });
      setNetworkFeedback(feedback);
      showToast({ kind: 'success', title: shouldRestart ? '远程监听设置已生效' : '监听设置已保存' });
    } catch (err) {
      setNetworkError(err instanceof Error ? err.message : String(err));
    } finally { setBusyMode('idle'); }
  };

  return {
    portInput, setPortInput, bindHost, setBindHost, allowedDomains, domainDraft, setDomainDraft,
    publicBaseUrl, setPublicBaseUrl, copiedUrl, saving: busyMode === 'saving', restarting: busyMode === 'restarting',
    networkError, networkFeedback, handleAddDomain, handleSaveNetwork,
    removeDomain: (d: string) => setAllowedDomains((prev) => prev.filter((item) => item !== d)),
    handleCopyRemoteUrl: (url: string) => triggerClipboardToast(url, '已复制 Web 访问地址', setCopiedUrl),
  };
}

function useRemotePasswordState() {
  const remotePassword = useDaemonStore((s) => s.settings.remoteAccess.password);
  const [passwordDraft, setPasswordDraft] = useState(remotePassword);
  const [showPassword, setShowPassword] = useState(false);
  const [copiedPassword, setCopiedPassword] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordFeedback, setPasswordFeedback] = useState<string | null>(null);

  useEffect(() => { setPasswordDraft(remotePassword); }, [remotePassword]);

  const handleSavePassword = async (): Promise<void> => {
    setSavingPassword(true); setPasswordError(null); setPasswordFeedback(null);
    try {
      await daemonStore.saveSettings({ remoteAccess: { password: passwordDraft } });
      setPasswordFeedback(passwordDraft ? '远程密码已保存至 .mbot/settings.json。' : '已清空密码，远程访问现已关闭。');
      showToast({ kind: 'success', title: passwordDraft ? '远程密码已更新' : '已禁用远程访问' });
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : String(err));
    } finally { setSavingPassword(false); }
  };

  return {
    passwordDraft, setPasswordDraft, showPassword, copiedPassword, savingPassword, passwordError, passwordFeedback,
    toggleShowPassword: () => setShowPassword((prev) => !prev),
    handleSavePassword,
    handleGeneratePassword: () => { setPasswordDraft(generateStrongRemotePassword()); setShowPassword(true); },
    handleCopyPassword: () => triggerClipboardToast(passwordDraft, '已复制远程密码', setCopiedPassword),
  };
}

function useRemotePairAndSessionsState(enabled: boolean) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairResult, setPairResult] = useState<RemotePairCodeResponse | null>(null);
  const [copiedPairLink, setCopiedPairLink] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<RemoteAuthSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const refreshSessions = async (): Promise<void> => {
    if (!enabled) return;
    setSessionsLoading(true);
    try { setSessions(await listRemoteAuthSessions(daemonBaseUrl)); }
    catch { setSessions([]); }
    finally { setSessionsLoading(false); }
  };

  useEffect(() => {
    if (enabled) void refreshSessions();
    else setSessions([]);
  }, [daemonBaseUrl, enabled]);

  const handleGeneratePairLink = async (): Promise<void> => {
    setPairBusy(true); setPairError(null);
    try { setPairResult(await createRemotePairCode(daemonBaseUrl)); setCopiedPairLink(false); }
    catch (err) { setPairError(err instanceof Error ? err.message : String(err)); }
    finally { setPairBusy(false); }
  };

  const handleRevokeSession = async (sessionId: string): Promise<void> => {
    setRevokingId(sessionId);
    try {
      await revokeRemoteAuthSession(daemonBaseUrl, sessionId);
      setSessions((prev) => prev.filter((item) => item.id !== sessionId));
      showToast({ kind: 'success', title: '已吊销远程设备会话' });
    } catch (err) {
      showToast({ kind: 'error', title: '吊销失败', detail: err instanceof Error ? err.message : String(err) });
    } finally { setRevokingId(null); }
  };

  return {
    pairBusy, pairResult, copiedPairLink, pairError, sessions, sessionsLoading, revokingId,
    refreshSessions, handleGeneratePairLink, handleRevokeSession,
    handleCopyPairLink: (link: string) => triggerClipboardToast(link, '已复制 5 分钟免密授权链接', setCopiedPairLink),
  };
}

function resolveRemoteHostLabel(activeName: string | undefined, daemonBaseUrl: string): string {
  if (activeName?.trim()) return activeName.trim();
  try {
    const host = new URL(daemonBaseUrl).host;
    if (host) return host;
  } catch { /* fall back */ }
  return '远端主机';
}

function RemoteServerExposureHost(props: {
  readonly enabled: boolean;
  readonly isManagingRemoteHost: boolean;
  readonly remoteHostName: string;
  readonly effectiveBaseUrl: string;
  readonly fallbackPort: number;
  readonly activeServerId: string;
  readonly onGoClient: () => void;
}) {
  const net = useRemoteNetworkDraft(props.activeServerId);
  const pwd = useRemotePasswordState();
  const pair = useRemotePairAndSessionsState(props.enabled);
  if (!props.enabled) return <RemoteServerDisconnectedEmptyState onGoClient={props.onGoClient} />;
  return (
    <>
      <ServerConfigTargetBar isManagingRemoteHost={props.isManagingRemoteHost} remoteHostName={props.remoteHostName} effectiveBaseUrl={props.effectiveBaseUrl} />
      {props.isManagingRemoteHost ? (
        <h3 className="mbot-remote-group__title" data-testid="remote-host-config-heading">
          {`当前远端主机监听与访问授权（${props.remoteHostName}）`}
        </h3>
      ) : null}
      <RemoteNetworkPanel
        portInput={net.portInput} fallbackPort={props.fallbackPort} bindHost={net.bindHost} allowedDomains={net.allowedDomains}
        domainDraft={net.domainDraft} publicBaseUrl={net.publicBaseUrl} copiedUrl={net.copiedUrl}
        saving={net.saving} restarting={net.restarting} networkError={net.networkError} networkFeedback={net.networkFeedback}
        onPortChange={net.setPortInput} onBindHostChange={net.setBindHost} onDomainDraftChange={net.setDomainDraft}
        onAddDomain={net.handleAddDomain} onRemoveDomain={net.removeDomain} onPublicBaseUrlChange={net.setPublicBaseUrl}
        onCopyRemoteUrl={net.handleCopyRemoteUrl}
        onOpenWebUrl={isTauriDesktopRuntime() ? (url) => { void openExternalUrl(url); } : undefined}
        onSaveNetwork={() => void net.handleSaveNetwork(false)} onSaveAndRestart={() => void net.handleSaveNetwork(true)}
      />
      <RemoteAuthPanel
        passwordDraft={pwd.passwordDraft} showPassword={pwd.showPassword} copiedPassword={pwd.copiedPassword}
        savingPassword={pwd.savingPassword} passwordError={pwd.passwordError} passwordFeedback={pwd.passwordFeedback}
        pairBusy={pair.pairBusy} pairResult={pair.pairResult} copiedPairLink={pair.copiedPairLink} pairError={pair.pairError}
        sessions={pair.sessions} sessionsLoading={pair.sessionsLoading} revokingId={pair.revokingId}
        onPasswordDraftChange={pwd.setPasswordDraft} onToggleShowPassword={pwd.toggleShowPassword}
        onGeneratePassword={pwd.handleGeneratePassword} onCopyPassword={pwd.handleCopyPassword}
        onSavePassword={() => void pwd.handleSavePassword()} onGeneratePairLink={() => void pair.handleGeneratePairLink()}
        onCopyPairLink={pair.handleCopyPairLink} onRefreshSessions={() => void pair.refreshSessions()}
        onRevokeSession={(id) => void pair.handleRevokeSession(id)}
      />
    </>
  );
}

function RemoteAccessPageHeader({ canHostLocal }: { readonly canHostLocal: boolean }) {
  return (
    <header className="mbot-remote-header">
      <h2 className="mbot-remote-header__title">{canHostLocal ? '远程访问' : '服务器连接'}</h2>
      <p className="mbot-remote-header__sub">
        {canHostLocal
          ? '清晰区分客户端连接与本机/远端服务端对外访问配置，切换目标主机时互不干扰。'
          : '连接并切换远端 MBot 主机服务；连接成功后可管理该远端主机的监听端口、访问密码与授权设备。'}
      </p>
    </header>
  );
}

function useRemoteSectionContext(props: { readonly pureClient?: boolean; readonly initialTab?: RemoteSettingsTab }) {
  const canHostLocal = props.pureClient !== undefined ? !props.pureClient : canHostLocalDaemon();
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess.listenPort);
  const { activeServerId, profiles } = useServerProfilesStore();
  const activeProfile = activeServerId === LOCAL_SERVER_ID ? null : (profiles.find((p) => p.id === activeServerId) ?? null);
  const effectiveBaseUrl = resolveEffectiveRemoteUrl(daemonBaseUrl);
  const connectedRemote = hasConnectedRemoteHost({ daemonBaseUrl, connectionStatus, health });
  const roleInfo = resolveCurrentDeviceRole({
    canHostLocal, activeServerId, daemonBaseUrl: effectiveBaseUrl, activeServerName: activeProfile?.name,
    isConnectedRemote: canHostLocal ? undefined : connectedRemote,
  });
  const [activeTab, setActiveTab] = useState<RemoteSettingsTab>(() => props.initialTab ?? resolveDefaultRemoteTab(roleInfo.role));
  const [switchingToLocal, setSwitchingToLocal] = useState(false);

  useEffect(() => {
    if (!props.initialTab) setActiveTab(resolveDefaultRemoteTab(roleInfo.role));
  }, [props.initialTab, roleInfo.role]);

  const handleSwitchLocal = async (): Promise<void> => {
    setSwitchingToLocal(true);
    try { await switchToLocalServer(); showToast({ kind: 'success', title: '已切换回本机守护进程' }); }
    catch (err) { showToast({ kind: 'error', title: '切换回本机失败', detail: err instanceof Error ? err.message : String(err) }); }
    finally { setSwitchingToLocal(false); }
  };

  return {
    canHostLocal, activeServerId, effectiveBaseUrl, roleInfo, activeTab, setActiveTab, switchingToLocal, handleSwitchLocal,
    showServerExposurePanels: canHostLocal || connectedRemote,
    isManagingRemoteHost: (canHostLocal || connectedRemote) && (!canHostLocal || roleInfo.isRemoteTarget),
    remoteHostName: resolveRemoteHostLabel(activeProfile?.name, effectiveBaseUrl),
    fallbackPort: health?.listenPort ?? configuredPort,
  };
}

export function RemoteAccessSettingsSection(props: { readonly pureClient?: boolean; readonly initialTab?: RemoteSettingsTab }) {
  const ctx = useRemoteSectionContext(props);
  return (
    <div className="mbot-remote-page" data-testid="remote-access-settings-section">
      <RemoteAccessPageHeader canHostLocal={ctx.canHostLocal} />
      <RemoteRoleOverviewHeader roleInfo={ctx.roleInfo} effectiveBaseUrl={ctx.effectiveBaseUrl} canHostLocal={ctx.canHostLocal} switchingToLocal={ctx.switchingToLocal} onSwitchToLocal={() => void ctx.handleSwitchLocal()} />
      <div className="mbot-remote-tabs" data-testid="remote-role-tabs">
        <SegmentedControl<RemoteSettingsTab> size="sm" ariaLabel="远程访问角色视图" value={ctx.activeTab} options={REMOTE_TAB_OPTIONS} onChange={ctx.setActiveTab} />
      </div>
      <div role="tabpanel" className="mbot-remote-tabpanel" data-testid="remote-tab-panel-client" hidden={ctx.activeTab !== 'client'}>
        <RemoteServersPanel pureClient={!ctx.canHostLocal} />
      </div>
      <div role="tabpanel" className="mbot-remote-tabpanel" data-testid="remote-tab-panel-server" hidden={ctx.activeTab !== 'server'}>
        <RemoteServerExposureHost
          enabled={ctx.showServerExposurePanels} isManagingRemoteHost={ctx.isManagingRemoteHost}
          remoteHostName={ctx.remoteHostName} effectiveBaseUrl={ctx.effectiveBaseUrl}
          fallbackPort={ctx.fallbackPort} activeServerId={ctx.activeServerId}
          onGoClient={() => ctx.setActiveTab('client')}
        />
      </div>
    </div>
  );
}
