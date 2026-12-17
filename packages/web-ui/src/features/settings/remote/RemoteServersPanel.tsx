/**
 * Purpose: Client-side Connected/Saved Hosts and server connection switcher panel for Settings.
 * Context: Manages saved remote HTTP profiles, pair-link quick connect, same-origin URL quick save, and capability-gated local/remote switching.
 * Exports/Usage: Export RemoteServersPanel from './RemoteServersPanel.tsx'.
 * Prerequisites: React 19, react-i18next, ./RemoteServersRows.tsx, ./RemoteServerForm.tsx, ./remoteServersModel.ts.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../../../components/ui/index.ts';
import { i18n } from '../../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../../store/daemonStore.ts';
import {
  LOCAL_SERVER_ID, addServerProfile, removeServerProfile, setActiveServerId, updateServerProfile,
  useServerProfilesStore, validateServerUrl, type SavedRemoteServerProfile,
} from '../../../store/serverProfilesStore.ts';
import type { ConnectionStatus } from '../../../types/index.ts';
import { getAndroidShellMode, isAndroidShell, readAndroidSwitcherOfflineUrl } from '../../../utils/androidShellBridge.ts';
import {
  hasConnectedRemoteHost, isPureRemoteClient, isSameOriginRemoteConnection,
  parsePairLinkInput, resolveEffectiveRemoteUrl,
} from '../../../utils/clientCapabilities.ts';
import { RemoteServerForm } from './RemoteServerForm.tsx';
import {
  ActiveServerBanner, AndroidLiveUiControls, CollapsibleAddHostBar, LocalServerRow, SavedServerRow,
} from './RemoteServersRows.tsx';
import {
  connectWithPairLink, describeActiveHostRole, handoffAndroidLiveUiIfSupported, switchToLocalServer, switchToRemoteServer,
  testRemoteServerConnection, type RemoteServerProbeResult,
} from './remoteServersModel.ts';

function extractOriginHostLabel(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

function saveCurrentOriginProfile(effectiveBaseUrl: string): void {
  if (!effectiveBaseUrl) return;
  const added = addServerProfile({ name: extractOriginHostLabel(effectiveBaseUrl), url: effectiveBaseUrl, password: '' });
  setActiveServerId(added.id);
  showToast({ kind: 'success', title: i18n.t('settings:remote.servers.savedOriginToast', { name: added.name }) });
}

async function saveServerFormEntry(params: {
  readonly editingId: string | null;
  readonly name: string;
  readonly cleanUrl: string;
  readonly password: string;
  readonly unconnectedPureClient: boolean;
}): Promise<void> {
  if (params.editingId) {
    updateServerProfile(params.editingId, { name: params.name, url: params.cleanUrl, password: params.password });
    showToast({ kind: 'success', title: i18n.t('settings:remote.servers.updatedToast') });
    return;
  }
  const added = addServerProfile({ name: params.name, url: params.cleanUrl, password: params.password });
  if (params.unconnectedPureClient) {
    await switchToRemoteServer(added);
    showToast({ kind: 'success', title: i18n.t('settings:remote.servers.connectedToast', { name: added.name }) });
    return;
  }
  showToast({ kind: 'success', title: i18n.t('settings:remote.servers.addedToast', { name: added.name }) });
}

function useRemoteFormFields() {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [password, setPassword] = useState('');
  const [pairLinkInput, setPairLinkInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<RemoteServerProbeResult | null>(null);

  const resetForm = (): void => {
    setEditingId(null); setName(''); setUrl(''); setPassword(''); setPairLinkInput('');
    setShowPassword(false); setFormError(null); setProbeResult(null);
  };
  const startEdit = (p: SavedRemoteServerProfile): void => {
    setEditingId(p.id); setName(p.name); setUrl(p.url); setPassword(p.password);
    setPairLinkInput(''); setFormError(null); setProbeResult(null);
  };
  const handleUrlChange = (next: string): void => {
    const parsedPair = parsePairLinkInput(next);
    if (parsedPair) { setUrl(parsedPair.baseUrl); setPairLinkInput(next.trim()); } else { setUrl(next); }
  };
  return {
    editingId, name, setName, url, handleUrlChange, password, setPassword, pairLinkInput, setPairLinkInput,
    showPassword, toggleShowPassword: () => setShowPassword((v) => !v),
    formError, setFormError, probeResult, setProbeResult, resetForm, startEdit,
  };
}

function useRemoteServerFormState(unconnectedPureClient: boolean) {
  const fields = useRemoteFormFields();
  const [testingForm, setTestingForm] = useState(false);
  const [savingForm, setSavingForm] = useState(false);
  const [pairConnecting, setPairConnecting] = useState(false);

  const handleTestForm = async (): Promise<void> => {
    fields.setFormError(null); setTestingForm(true);
    try {
      fields.setProbeResult(await testRemoteServerConnection({ url: fields.url, password: fields.password }));
    } finally { setTestingForm(false); }
  };
  const handleConnectPairLink = async (): Promise<void> => {
    fields.setFormError(null); setPairConnecting(true);
    try {
      const profile = await connectWithPairLink(fields.pairLinkInput);
      showToast({ kind: 'success', title: i18n.t('settings:remote.servers.connectedToast', { name: profile.name }) });
      fields.resetForm();
    } catch (err) { fields.setFormError(err instanceof Error ? err.message : String(err)); }
    finally { setPairConnecting(false); }
  };
  const handleSaveForm = async (): Promise<void> => {
    const check = validateServerUrl(fields.url);
    if (!check.valid) { fields.setFormError(check.error); return; }
    fields.setFormError(null); setSavingForm(true);
    try {
      await saveServerFormEntry({
        editingId: fields.editingId, name: fields.name, cleanUrl: check.url, password: fields.password, unconnectedPureClient,
      });
      fields.resetForm();
    } catch (err) { fields.setFormError(err instanceof Error ? err.message : String(err)); }
    finally { setSavingForm(false); }
  };
  return { ...fields, testingForm, savingForm, pairConnecting, handleTestForm, handleConnectPairLink, handleSaveForm };
}

function useRemoteServerSwitchActions(activeServerId: string, editingId: string | null, resetForm: () => void, pureClient: boolean) {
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
    try { await switchToRemoteServer(profile); showToast({ kind: 'success', title: i18n.t('settings:remote.servers.switchedRemoteToast', { name: profile.name }) }); }
    catch (err) { showToast({ kind: 'error', title: i18n.t('settings:remote.servers.switchFailToast'), detail: err instanceof Error ? err.message : String(err) }); }
    finally { setSwitchingId(null); }
  };
  const handleSwitchLocal = async (): Promise<void> => {
    if (pureClient) return;
    setSwitchingId(LOCAL_SERVER_ID);
    try { await switchToLocalServer(); showToast({ kind: 'success', title: i18n.t('settings:remote.servers.switchedLocalToast') }); }
    catch (err) { showToast({ kind: 'error', title: i18n.t('settings:remote.servers.switchLocalFailToast'), detail: err instanceof Error ? err.message : String(err) }); }
    finally { setSwitchingId(null); }
  };
  const handleDelete = (profile: SavedRemoteServerProfile): void => {
    const wasActive = activeServerId === profile.id;
    removeServerProfile(profile.id);
    if (editingId === profile.id) resetForm();
    showToast({ kind: 'info', title: i18n.t('settings:remote.servers.deletedToast', { name: profile.name }) });
    if (wasActive && !pureClient) void handleSwitchLocal();
    else if (wasActive) { setActiveServerId(LOCAL_SERVER_ID); void daemonStore.setDaemonBaseUrl(''); }
  };
  return { testingRowId, rowProbes, switchingId, handleTestRow, handleSwitchRemote, handleSwitchLocal, handleDelete };
}

function hasSavedProfileUrl(profiles: readonly SavedRemoteServerProfile[], url: string): boolean {
  return url.length > 0 && profiles.some((p) => p.url === url);
}

function resolveRemotePanelMeta(params: {
  readonly pureClient: boolean;
  readonly activeServerId: string;
  readonly profiles: readonly SavedRemoteServerProfile[];
  readonly daemonBaseUrl: string;
  readonly connectionStatus: ConnectionStatus;
  readonly health: unknown;
}) {
  const effectiveBaseUrl = resolveEffectiveRemoteUrl(params.daemonBaseUrl);
  const connectedRemote = hasConnectedRemoteHost({ daemonBaseUrl: params.daemonBaseUrl, connectionStatus: params.connectionStatus, health: params.health });
  const activeProfile = params.activeServerId === LOCAL_SERVER_ID ? null : (params.profiles.find((p) => p.id === params.activeServerId) ?? null);
  const sameOriginConnected = params.pureClient && connectedRemote && activeProfile === null && isSameOriginRemoteConnection(params.daemonBaseUrl);
  const canQuickSaveCurrent = sameOriginConnected && !hasSavedProfileUrl(params.profiles, effectiveBaseUrl);
  const unconnectedPureClient = params.pureClient && !connectedRemote && activeProfile === null;
  const heading = i18n.t(params.pureClient ? 'settings:remote.servers.titlePure' : 'settings:remote.servers.titleHost');
  return { effectiveBaseUrl, connectedRemote, activeProfile, sameOriginConnected, canQuickSaveCurrent, unconnectedPureClient, heading };
}

function renderBottomFormSlot(params: {
  readonly formAtTop: boolean;
  readonly collapseForm: boolean;
  readonly formElement: ReactNode;
  readonly onExpand: () => void;
}): ReactNode {
  if (params.formAtTop) return null;
  return params.collapseForm ? <CollapsibleAddHostBar onExpand={params.onExpand} /> : params.formElement;
}

function useAndroidLiveUiHandoff(targetLiveUrl: string | null) {
  const [handingOff, setHandingOff] = useState(false);
  const handleOpenLiveUi = async (): Promise<void> => {
    if (!targetLiveUrl) return;
    setHandingOff(true);
    try {
      const outcome = await handoffAndroidLiveUiIfSupported(targetLiveUrl);
      if (outcome === 'fallback_bundled') showToast({ kind: 'info', title: i18n.t('settings:remote.servers.androidLiveFallbackToast') });
    } finally { setHandingOff(false); }
  };
  return { handingOff, handleOpenLiveUi };
}

function resolveTargetLiveUrl(activeProfile: SavedRemoteServerProfile | null, connectedRemote: boolean, effectiveBaseUrl: string): string | null {
  if (activeProfile) return activeProfile.url;
  return connectedRemote && effectiveBaseUrl ? effectiveBaseUrl : null;
}

function renderAndroidControlsIfEnabled(enabled: boolean, targetLiveUrl: string | null, handingOff: boolean, onOpenLiveUi: () => void) {
  if (!enabled) return null;
  return (
    <AndroidLiveUiControls
      shellMode={getAndroidShellMode() ?? 'bundled'}
      targetLiveUrl={targetLiveUrl}
      offlineUrl={readAndroidSwitcherOfflineUrl()}
      handingOff={handingOff}
      onOpenLiveUi={onOpenLiveUi}
    />
  );
}

function renderRemoteServerForm(form: ReturnType<typeof useRemoteServerFormState>, pureClient: boolean, unconnectedPureClient: boolean) {
  return (
    <RemoteServerForm
      editingId={form.editingId} pureClient={pureClient} unconnectedPureClient={unconnectedPureClient}
      name={form.name} url={form.url} password={form.password} pairLinkInput={form.pairLinkInput}
      showPassword={form.showPassword} testing={form.testingForm} saving={form.savingForm} pairConnecting={form.pairConnecting}
      formError={form.formError} probeResult={form.probeResult}
      onNameChange={form.setName} onUrlChange={form.handleUrlChange} onPasswordChange={form.setPassword}
      onPairLinkChange={form.setPairLinkInput} onToggleShowPassword={form.toggleShowPassword}
      onTestConnection={() => void form.handleTestForm()} onConnectPairLink={() => void form.handleConnectPairLink()}
      onSave={() => void form.handleSaveForm()} onCancelEdit={form.resetForm}
    />
  );
}

function renderSavedServerRows(
  profiles: readonly SavedRemoteServerProfile[],
  activeProfileId: string | null,
  actions: ReturnType<typeof useRemoteServerSwitchActions>,
  onEdit: (profile: SavedRemoteServerProfile) => void,
) {
  return profiles.map((profile) => (
    <SavedServerRow
      key={profile.id} profile={profile} isActive={activeProfileId === profile.id}
      testingId={actions.testingRowId} switchingId={actions.switchingId} probeResult={actions.rowProbes[profile.id] ?? null}
      onTest={() => void actions.handleTestRow(profile)} onSwitch={() => void actions.handleSwitchRemote(profile)}
      onEdit={() => onEdit(profile)} onDelete={() => actions.handleDelete(profile)}
    />
  ));
}

export function RemoteServersPanel(props: { readonly pureClient?: boolean; readonly androidShell?: boolean }) {
  const { t } = useTranslation('settings');
  const pureClient = props.pureClient ?? isPureRemoteClient();
  const androidShell = props.androidShell ?? isAndroidShell();
  const { activeServerId, profiles } = useServerProfilesStore();
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const health = useDaemonStore((s) => s.health);
  const meta = resolveRemotePanelMeta({ pureClient, activeServerId, profiles, daemonBaseUrl, connectionStatus, health });
  const form = useRemoteServerFormState(meta.unconnectedPureClient);
  const actions = useRemoteServerSwitchActions(activeServerId, form.editingId, form.resetForm, pureClient);
  const [formExpanded, setFormExpanded] = useState(false);
  const targetLiveUrl = resolveTargetLiveUrl(meta.activeProfile, meta.connectedRemote, meta.effectiveBaseUrl);
  const liveHandoff = useAndroidLiveUiHandoff(targetLiveUrl);
  const roleSummary = describeActiveHostRole({
    pureClient, activeServerId, activeProfileName: meta.activeProfile?.name,
    effectiveBaseUrl: meta.effectiveBaseUrl, connectedRemote: meta.connectedRemote,
  });
  const formAtTop = meta.unconnectedPureClient && !form.editingId;
  const collapseForm = meta.sameOriginConnected && !form.editingId && !formExpanded;
  const formElement = renderRemoteServerForm(form, pureClient, meta.unconnectedPureClient);

  return (
    <section className="mbot-remote-group" aria-label={meta.heading} data-testid="remote-servers-panel">
      <h3 className="mbot-remote-group__title">{meta.heading}</h3>
      <span className="mbot-remote-row__sub" style={{ padding: '0 2px' }} data-testid="remote-client-panel-hint">
        {t(pureClient ? 'remote.servers.hintPure' : 'remote.servers.hintHost', { roleBadge: roleSummary.roleBadge })}
      </span>
      <div className="mbot-remote-list" data-testid="remote-server-list">
        {renderAndroidControlsIfEnabled(androidShell, targetLiveUrl, liveHandoff.handingOff, () => void liveHandoff.handleOpenLiveUi())}
        {formAtTop ? formElement : null}
        <ActiveServerBanner activeProfile={meta.activeProfile} pureClient={pureClient} connectedRemote={meta.connectedRemote} sameOriginConnected={meta.sameOriginConnected} canQuickSaveCurrent={meta.canQuickSaveCurrent} effectiveBaseUrl={meta.effectiveBaseUrl} connectionStatus={connectionStatus} switchingId={actions.switchingId} onSwitchLocal={() => void actions.handleSwitchLocal()} onSaveCurrentOrigin={() => saveCurrentOriginProfile(meta.effectiveBaseUrl)} />
        {!pureClient ? <LocalServerRow isLocalActive={meta.activeProfile === null} switchingId={actions.switchingId} onSwitchLocal={() => void actions.handleSwitchLocal()} /> : null}
        {renderSavedServerRows(profiles, meta.activeProfile?.id ?? null, actions, form.startEdit)}
        {renderBottomFormSlot({ formAtTop, collapseForm, formElement, onExpand: () => setFormExpanded(true) })}
      </div>
    </section>
  );
}
