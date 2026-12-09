/**
 * Purpose: Dedicated Settings tab「远程访问」managing listen port/host, Allowed Domains, Public URL copy, plaintext password, mobile pair links, active sessions, and Phase 2/3 shells.
 * Context: Mounted inside SettingsView when activeTab === 'remote', syncing both .mbot/settings.json and Tauri desktop port config.
 * Exports/Usage: Export RemoteAccessSettingsSection from './RemoteAccessSettingsSection.tsx' or './index.ts'.
 * Prerequisites: React 19, ../../../api/remoteAuthClient.ts, ../../../api/runtimeControlClient.ts, ../../../store/daemonStore.ts, ../../../utils/desktopBridge.ts.
 */
import { useEffect, useState } from 'react';
import {
  createRemotePairCode,
  listRemoteAuthSessions,
  revokeRemoteAuthSession,
} from '../../../api/remoteAuthClient.ts';
import { requestRestartDaemon, waitForDaemonHealthRecovery } from '../../../api/runtimeControlClient.ts';
import { showToast } from '../../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../../store/daemonStore.ts';
import {
  normalizeAllowedDomainInput,
  normalizePublicBaseUrlInput,
  type RemoteAuthSessionSummary,
  type RemoteBindHost,
  type RemotePairCodeResponse,
} from '../../../types/index.ts';
import { copyTextToClipboard } from '../../../utils/clipboard.ts';
import { isTauriDesktopRuntime, restartDaemon, setDaemonPort } from '../../../utils/desktopBridge.ts';
import { RemoteAuthPanel } from './RemoteAuthPanel.tsx';
import { RemoteNetworkPanel } from './RemoteNetworkPanel.tsx';
import { RemoteServersPanel } from './RemoteServersPanel.tsx';
import { generateStrongRemotePassword, validateListenPortInput } from './remoteAccessModel.ts';
import './remoteAccess.css';

interface ValidatedNetworkPatch {
  readonly listenPort: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly publicBaseUrl: string;
}

function validateNetworkForm(
  portInput: string,
  bindHost: RemoteBindHost,
  allowedDomains: readonly string[],
  publicBaseUrl: string,
): { ok: true; patch: ValidatedNetworkPatch } | { ok: false; error: string } {
  const portCheck = validateListenPortInput(portInput);
  if (!portCheck.valid) return { ok: false, error: portCheck.error };
  const trimmedPublic = publicBaseUrl.trim();
  const normalizedPublic = normalizePublicBaseUrlInput(trimmedPublic);
  if (trimmedPublic && !normalizedPublic) {
    return { ok: false, error: '外部访问域名必须为有效的 http:// 或 https:// 地址。' };
  }
  return { ok: true, patch: { listenPort: portCheck.port, bindHost, allowedDomains, publicBaseUrl: normalizedPublic } };
}

async function resolveNextBaseUrl(oldBaseUrl: string, newPort: number, portChanged: boolean): Promise<string> {
  if (!portChanged) return oldBaseUrl;
  if (isTauriDesktopRuntime()) {
    const updated = await setDaemonPort(newPort);
    return updated?.daemonUrl ?? oldBaseUrl;
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(oldBaseUrl)) {
    const parsed = new URL(oldBaseUrl);
    parsed.port = String(newPort);
    return parsed.origin;
  }
  return oldBaseUrl;
}

async function syncDesktopAndRestartDaemon(params: {
  oldBaseUrl: string;
  newPort: number;
  portChanged: boolean;
  previousPid: number | null;
}): Promise<string> {
  const isDesktop = isTauriDesktopRuntime();
  const targetBaseUrl = await resolveNextBaseUrl(params.oldBaseUrl, params.newPort, params.portChanged);
  try {
    await requestRestartDaemon(params.oldBaseUrl);
  } catch (err) {
    if (!isDesktop || !(await restartDaemon())) throw err;
  }
  if (targetBaseUrl !== params.oldBaseUrl) await daemonStore.setDaemonBaseUrl(targetBaseUrl);
  const recovered = await waitForDaemonHealthRecovery(targetBaseUrl, { previousPid: params.previousPid });
  await daemonStore.bootstrap();
  return recovered
    ? `已保存并重启 Daemon（端口 ${params.newPort}，PID ${recovered.daemonPid ?? '-'}）。`
    : `已保存并触发 Daemon 重启（目标端口 ${params.newPort}）。`;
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

async function persistNetworkSettings(params: {
  patch: ValidatedNetworkPatch;
  previousPort: number;
  daemonBaseUrl: string;
  daemonPid: number | null;
  shouldRestart: boolean;
}): Promise<string> {
  const portChanged = params.patch.listenPort !== params.previousPort;
  await daemonStore.saveSettings({ remoteAccess: params.patch });
  if (isTauriDesktopRuntime() && portChanged && !params.shouldRestart) {
    await setDaemonPort(params.patch.listenPort);
  }
  if (!params.shouldRestart) {
    return portChanged ? '监听设置已保存，重启 Daemon 后新端口生效。' : '反代域名与访问地址已保存并立即生效。';
  }
  return syncDesktopAndRestartDaemon({
    oldBaseUrl: params.daemonBaseUrl,
    newPort: params.patch.listenPort,
    portChanged,
    previousPid: params.daemonPid,
  });
}

function useRemoteNetworkDraft() {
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
      const feedback = await persistNetworkSettings({ patch: checked.patch, previousPort: remote.listenPort, daemonBaseUrl, daemonPid, shouldRestart });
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
    setSavingPassword(true);
    setPasswordError(null);
    setPasswordFeedback(null);
    try {
      await daemonStore.saveSettings({ remoteAccess: { password: passwordDraft } });
      setPasswordFeedback(passwordDraft ? '远程密码已保存至 .mbot/settings.json。' : '已清空密码，远程访问现已关闭。');
      showToast({ kind: 'success', title: passwordDraft ? '远程密码已更新' : '已禁用远程访问' });
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPassword(false);
    }
  };

  return {
    passwordDraft, setPasswordDraft, showPassword, copiedPassword, savingPassword, passwordError, passwordFeedback,
    toggleShowPassword: () => setShowPassword((prev) => !prev),
    handleSavePassword,
    handleGeneratePassword: () => { setPasswordDraft(generateStrongRemotePassword()); setShowPassword(true); },
    handleCopyPassword: () => triggerClipboardToast(passwordDraft, '已复制远程密码', setCopiedPassword),
  };
}

function useRemotePairAndSessionsState() {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairResult, setPairResult] = useState<RemotePairCodeResponse | null>(null);
  const [copiedPairLink, setCopiedPairLink] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<RemoteAuthSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const refreshSessions = async (): Promise<void> => {
    setSessionsLoading(true);
    try { setSessions(await listRemoteAuthSessions(daemonBaseUrl)); }
    catch { setSessions([]); }
    finally { setSessionsLoading(false); }
  };

  useEffect(() => { void refreshSessions(); }, [daemonBaseUrl]);

  const handleGeneratePairLink = async (): Promise<void> => {
    setPairBusy(true);
    setPairError(null);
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
    } finally {
      setRevokingId(null);
    }
  };

  return {
    pairBusy, pairResult, copiedPairLink, pairError, sessions, sessionsLoading, revokingId,
    refreshSessions, handleGeneratePairLink, handleRevokeSession,
    handleCopyPairLink: (link: string) => triggerClipboardToast(link, '已复制 5 分钟免密授权链接', setCopiedPairLink),
  };
}

export function RemoteAccessSettingsSection() {
  const livePort = useDaemonStore((s) => s.health?.listenPort);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess.listenPort);
  const net = useRemoteNetworkDraft();
  const pwd = useRemotePasswordState();
  const pair = useRemotePairAndSessionsState();
  return (
    <div className="mbot-remote-page" data-testid="remote-access-settings-section">
      <header className="mbot-remote-header">
        <h2 className="mbot-remote-header__title">远程访问</h2>
        <p className="mbot-remote-header__sub">
          管理并切换远程 HTTP 服务器，或配置本机监听端口、反代域名白名单、明文纯密码与手机 5 分钟免密授权链接。
        </p>
      </header>
      <RemoteServersPanel />
      <RemoteNetworkPanel
        portInput={net.portInput} fallbackPort={livePort ?? configuredPort} bindHost={net.bindHost} allowedDomains={net.allowedDomains}
        domainDraft={net.domainDraft} publicBaseUrl={net.publicBaseUrl} copiedUrl={net.copiedUrl}
        saving={net.saving} restarting={net.restarting} networkError={net.networkError} networkFeedback={net.networkFeedback}
        onPortChange={net.setPortInput} onBindHostChange={net.setBindHost} onDomainDraftChange={net.setDomainDraft}
        onAddDomain={net.handleAddDomain} onRemoveDomain={net.removeDomain} onPublicBaseUrlChange={net.setPublicBaseUrl}
        onCopyRemoteUrl={net.handleCopyRemoteUrl}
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
    </div>
  );
}
