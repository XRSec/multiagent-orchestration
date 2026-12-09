/**
 * Purpose: Paseo-style「服务器连接与切换」panel replacing the Phase 2 placeholder in Settings「远程访问」.
 * Context: Manages client-side saved HTTP server profiles, tests connectivity/auth, and performs one-click switching between local and remote servers.
 * Exports/Usage: Export RemoteServersPanel from './RemoteServersPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../store/serverProfilesStore.ts, ../../../store/daemonStore.ts, ./RemoteServerForm.tsx, ./remoteServersModel.ts.
 */
import { useState } from 'react';
import { ArrowRightLeft, Laptop, Pencil, PlugZap, RotateCcw, Server, Trash2 } from 'lucide-react';
import { Badge, Button, showToast } from '../../../components/ui/index.ts';
import { useDaemonStore } from '../../../store/daemonStore.ts';
import {
  LOCAL_SERVER_ID, addServerProfile, removeServerProfile, updateServerProfile,
  useServerProfilesStore, validateServerUrl, type SavedRemoteServerProfile,
} from '../../../store/serverProfilesStore.ts';
import type { ConnectionStatus } from '../../../types/index.ts';
import { RemoteServerForm } from './RemoteServerForm.tsx';
import {
  switchToLocalServer, switchToRemoteServer, testRemoteServerConnection, type RemoteServerProbeResult,
} from './remoteServersModel.ts';

function resolveBannerPill(status: ConnectionStatus): { label: string; tone: 'ok' | 'warn' | 'danger' } {
  if (status === 'connected') return { label: '在线', tone: 'ok' };
  if (status === 'offline') return { label: '离线', tone: 'danger' };
  return { label: '连接中', tone: 'warn' };
}

function ActiveServerBanner(props: {
  readonly activeProfile: SavedRemoteServerProfile | null;
  readonly connectionStatus: ConnectionStatus;
  readonly switchingId: string | null;
  readonly onSwitchLocal: () => void;
}) {
  const pill = resolveBannerPill(props.connectionStatus);
  const isRemote = props.activeProfile !== null;
  return (
    <div className="mbot-remote-row mbot-remote-banner" data-testid="remote-active-connection-banner">
      <div className="mbot-remote-row__main">
        <div className="mbot-remote-row__title-line">
          {isRemote ? <Server size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />}
          <span className="mbot-remote-row__title">
            {isRemote && props.activeProfile ? `远程服务器 · ${props.activeProfile.name}` : '本机内置 Server'}
          </span>
          <Badge tone={pill.tone} size="xs">{pill.label}</Badge>
        </div>
        <span className="mbot-remote-row__sub">
          {isRemote && props.activeProfile
            ? `当前连接地址：${props.activeProfile.url}（服务端独立常驻，可随时一键切回本机）`
            : '当前连接本机内置 Daemon，可添加并切换至局域网 / Tailscale / 公网 HTTP 服务器'}
        </span>
      </div>
      {isRemote ? (
        <div className="mbot-remote-row__right">
          <Button type="button" variant="secondary" size="sm" loading={props.switchingId === LOCAL_SERVER_ID} disabled={props.switchingId !== null} data-testid="switch-to-local-banner-btn" onClick={props.onSwitchLocal}>
            <RotateCcw size={13} aria-hidden="true" /><span>切换回本机内置 Server</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function LocalServerRow(props: { readonly isLocalActive: boolean; readonly switchingId: string | null; readonly onSwitchLocal: () => void }) {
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

function SavedServerRow(props: {
  readonly profile: SavedRemoteServerProfile;
  readonly isActive: boolean;
  readonly testingId: string | null;
  readonly switchingId: string | null;
  readonly probeResult: RemoteServerProbeResult | null;
  readonly onTest: () => void;
  readonly onSwitch: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const { profile } = props;
  return (
    <div className="mbot-remote-row mbot-remote-row--column" data-testid={`server-row-${profile.id}`}>
      <div className="mbot-remote-server-top">
        <div className="mbot-remote-row__main">
          <div className="mbot-remote-row__title-line">
            <span className="mbot-remote-row__title">{profile.name}</span>
            {props.isActive ? <Badge tone="ok" size="xs">当前连接</Badge> : null}
            <Badge tone="neutral" size="xs">{profile.password ? '已设密码' : '无密码'}</Badge>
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
      {props.probeResult ? (
        <div className={props.probeResult.ok ? 'mbot-remote-feedback' : 'mbot-remote-error'} role="status" data-testid={`probe-result-${profile.id}`}>
          {props.probeResult.message}
        </div>
      ) : null}
    </div>
  );
}

function useRemoteServerFormState() {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<RemoteServerProbeResult | null>(null);
  const [testingForm, setTestingForm] = useState(false);
  const [savingForm, setSavingForm] = useState(false);

  const resetForm = (): void => {
    setEditingId(null); setName(''); setUrl(''); setPassword(''); setShowPassword(false); setFormError(null); setProbeResult(null);
  };
  const startEdit = (profile: SavedRemoteServerProfile): void => {
    setEditingId(profile.id); setName(profile.name); setUrl(profile.url); setPassword(profile.password); setFormError(null); setProbeResult(null);
  };
  const handleTestForm = async (): Promise<void> => {
    setFormError(null); setTestingForm(true);
    try { setProbeResult(await testRemoteServerConnection({ url, password })); } finally { setTestingForm(false); }
  };
  const handleSaveForm = (): void => {
    const check = validateServerUrl(url);
    if (!check.valid) { setFormError(check.error); return; }
    setFormError(null); setSavingForm(true);
    try {
      if (editingId) { updateServerProfile(editingId, { name, url: check.url, password }); showToast({ kind: 'success', title: '远程服务器配置已更新' }); }
      else { const added = addServerProfile({ name, url: check.url, password }); showToast({ kind: 'success', title: `已添加远程服务器「${added.name}」` }); }
      resetForm();
    } catch (err) { setFormError(err instanceof Error ? err.message : String(err)); }
    finally { setSavingForm(false); }
  };
  return {
    editingId, name, setName, url, setUrl, password, setPassword, showPassword,
    toggleShowPassword: () => setShowPassword((v) => !v), formError, probeResult,
    testingForm, savingForm, resetForm, startEdit, handleTestForm, handleSaveForm,
  };
}

function useRemoteServerSwitchActions(activeServerId: string, editingId: string | null, resetForm: () => void) {
  const [testingRowId, setTestingRowId] = useState<string | null>(null);
  const [rowProbes, setRowProbes] = useState<Record<string, RemoteServerProbeResult>>({});
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const handleTestRow = async (profile: SavedRemoteServerProfile): Promise<void> => {
    setTestingRowId(profile.id);
    try {
      const res = await testRemoteServerConnection({ url: profile.url, password: profile.password });
      setRowProbes((prev) => ({ ...prev, [profile.id]: res }));
    } finally { setTestingRowId(null); }
  };
  const handleSwitchRemote = async (profile: SavedRemoteServerProfile): Promise<void> => {
    setSwitchingId(profile.id);
    try { await switchToRemoteServer(profile); showToast({ kind: 'success', title: `已切换至远程服务器「${profile.name}」` }); }
    catch (err) { showToast({ kind: 'error', title: '切换服务器失败', detail: err instanceof Error ? err.message : String(err) }); }
    finally { setSwitchingId(null); }
  };
  const handleSwitchLocal = async (): Promise<void> => {
    setSwitchingId(LOCAL_SERVER_ID);
    try { await switchToLocalServer(); showToast({ kind: 'success', title: '已切换回本机内置 Server' }); }
    catch (err) { showToast({ kind: 'error', title: '切换回本机失败', detail: err instanceof Error ? err.message : String(err) }); }
    finally { setSwitchingId(null); }
  };
  const handleDelete = (profile: SavedRemoteServerProfile): void => {
    const wasActive = activeServerId === profile.id;
    removeServerProfile(profile.id);
    if (editingId === profile.id) resetForm();
    showToast({ kind: 'info', title: `已删除「${profile.name}」` });
    if (wasActive) void handleSwitchLocal();
  };
  return { testingRowId, rowProbes, switchingId, handleTestRow, handleSwitchRemote, handleSwitchLocal, handleDelete };
}

export function RemoteServersPanel() {
  const { activeServerId, profiles } = useServerProfilesStore();
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const form = useRemoteServerFormState();
  const actions = useRemoteServerSwitchActions(activeServerId, form.editingId, form.resetForm);
  const activeProfile = activeServerId === LOCAL_SERVER_ID ? null : (profiles.find((p) => p.id === activeServerId) ?? null);

  return (
    <section className="mbot-remote-group" aria-label="服务器连接与切换" data-testid="remote-servers-panel">
      <h3 className="mbot-remote-group__title">服务器连接与切换</h3>
      <div className="mbot-remote-list" data-testid="remote-server-list">
        <ActiveServerBanner activeProfile={activeProfile} connectionStatus={connectionStatus} switchingId={actions.switchingId} onSwitchLocal={() => void actions.handleSwitchLocal()} />
        <LocalServerRow isLocalActive={activeProfile === null} switchingId={actions.switchingId} onSwitchLocal={() => void actions.handleSwitchLocal()} />
        {profiles.map((profile) => (
          <SavedServerRow
            key={profile.id} profile={profile} isActive={activeProfile?.id === profile.id}
            testingId={actions.testingRowId} switchingId={actions.switchingId} probeResult={actions.rowProbes[profile.id] ?? null}
            onTest={() => void actions.handleTestRow(profile)} onSwitch={() => void actions.handleSwitchRemote(profile)}
            onEdit={() => form.startEdit(profile)} onDelete={() => actions.handleDelete(profile)}
          />
        ))}
        <RemoteServerForm
          editingId={form.editingId} name={form.name} url={form.url} password={form.password} showPassword={form.showPassword}
          testing={form.testingForm} saving={form.savingForm} formError={form.formError} probeResult={form.probeResult}
          onNameChange={form.setName} onUrlChange={form.setUrl} onPasswordChange={form.setPassword}
          onToggleShowPassword={form.toggleShowPassword} onTestConnection={() => void form.handleTestForm()}
          onSave={form.handleSaveForm} onCancelEdit={form.resetForm}
        />
      </div>
    </section>
  );
}
