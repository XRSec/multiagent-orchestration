/**
 * Purpose: Federated MBot-to-MBot group collaboration controls mounted inside GroupSettingsDrawer.
 * Context: Provides node identity editor, host invite/peer/trust controls, and peer connection/partner-mount controls.
 * Exports/Usage: Export FederationGroupSection and FederationGroupSectionProps from './FederationGroupSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./federationStore.ts, ./federation.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Globe, Link2, LogOut, ShieldCheck, Trash2, UserX } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type {
  CreateFederationInviteResult, CrossNodePolicy, FederationInviteRecord, FederationMountedAgentSummary,
  FederationNodeIdentity, FederationPeerSummary, FederationRoomState, PeerConnectionState,
} from '../../api/federationClient.ts';
import { Badge, Button, Input, SegmentedControl, showToast, type SegmentedOption } from '../../components/ui/index.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotInviteProtocolUrl } from '../../utils/mbotProtocol.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { federationStore, useFederationIdentity, useFederationRoom } from './federationStore.ts';
import './federation.css';

export interface FederationGroupSectionProps {
  readonly conversationId: string;
  readonly partners: readonly RegisteredPartnerRecord[];
}

function createPolicyOption(
  value: CrossNodePolicy,
  key: 'downgradeToAsk' | 'readOnlyOnly' | 'trustPeer',
): SegmentedOption<CrossNodePolicy> {
  return {
    value,
    get label() {
      return i18n.t(`partners:federation.policyOptions.${key}`);
    },
  };
}

export const CROSS_NODE_POLICY_OPTIONS: readonly SegmentedOption<CrossNodePolicy>[] = [
  createPolicyOption('downgrade_to_ask', 'downgradeToAsk'),
  createPolicyOption('read_only_only', 'readOnlyOnly'),
  createPolicyOption('trust_peer', 'trustPeer'),
];

function resolveConnectionPill(
  state: PeerConnectionState | undefined,
): { readonly label: string; readonly tone: 'ok' | 'warn' | 'danger' } {
  if (state === 'connected') return { label: i18n.t('partners:federation.connection.connected'), tone: 'ok' };
  if (state === 'connecting') return { label: i18n.t('partners:federation.connection.connecting'), tone: 'warn' };
  if (state === 'kicked') return { label: i18n.t('partners:federation.connection.kicked'), tone: 'danger' };
  return { label: i18n.t('partners:federation.connection.disconnected'), tone: 'danger' };
}

function isIdentityDirty(identity: FederationNodeIdentity | null, nameDraft: string, aliasDraft: string): boolean {
  const name = nameDraft.trim();
  const alias = aliasDraft.trim();
  if (!name || !alias) return false;
  return name !== (identity?.displayName ?? '') || alias !== (identity?.nodeAlias ?? '');
}

function NodeIdentityEditor({ identity, busy, onSave }: {
  readonly identity: FederationNodeIdentity | null;
  readonly busy: boolean;
  readonly onSave: (displayName: string, nodeAlias: string) => void;
}) {
  const { t } = useTranslation('partners');
  const [nameDraft, setNameDraft] = useState(identity?.displayName ?? '');
  const [aliasDraft, setAliasDraft] = useState(identity?.nodeAlias ?? '');
  useEffect(() => {
    if (identity) { setNameDraft(identity.displayName); setAliasDraft(identity.nodeAlias); }
  }, [identity?.nodeId, identity?.displayName, identity?.nodeAlias]);
  const dirty = isIdentityDirty(identity, nameDraft, aliasDraft);
  return (
    <div className="mbot-fed-card" data-testid="federation-identity-editor">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">{t('federation.localNodeIdentity')}</span>
        {identity ? <Badge tone="neutral" size="xs" mono>{identity.nodeId}</Badge> : null}
      </div>
      <div className="mbot-fed-identity-grid">
        <div className="mbot-fed-field">
          <label className="mbot-fed-label" htmlFor="mbot-fed-display-name">{t('federation.nodeDisplayName')}</label>
          <Input id="mbot-fed-display-name" size="sm" value={nameDraft} placeholder={t('federation.nodeDisplayNamePlaceholder')} data-testid="federation-identity-display-name" onChange={(e) => setNameDraft(e.target.value)} />
        </div>
        <div className="mbot-fed-field">
          <label className="mbot-fed-label" htmlFor="mbot-fed-node-alias">{t('federation.nodeAliasLabel')}</label>
          <Input id="mbot-fed-node-alias" size="sm" value={aliasDraft} placeholder={t('federation.nodeAliasPlaceholder')} data-testid="federation-identity-alias" onChange={(e) => setAliasDraft(e.target.value)} />
        </div>
      </div>
      <div className="mbot-fed-row">
        <span className="mbot-gs-section__hint">{t('federation.identityHint')}</span>
        <Button size="xs" variant="secondary" disabled={busy || !dirty} loading={busy} data-testid="federation-identity-save" onClick={() => onSave(nameDraft.trim(), aliasDraft.trim())}>{t('federation.saveIdentity')}</Button>
      </div>
    </div>
  );
}

function InvitePreviewCard({ latestInvite, onCopy }: {
  readonly latestInvite: CreateFederationInviteResult | null;
  readonly onCopy: (text: string, toastTitle: string) => void;
}) {
  const { t } = useTranslation('partners');
  if (!latestInvite) return null;
  return (
    <div className="mbot-fed-card" data-testid="federation-invite-preview">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">{t('federation.inviteCodeTitle')}</span>
        <div className="mbot-fed-badge-wrap">
          <Button size="xs" variant="secondary" data-testid="copy-federation-token-btn" onClick={() => onCopy(latestInvite.inviteToken, t('federation.copiedInviteToken'))}><Copy size={12} aria-hidden="true" /><span>{t('federation.copyInviteToken')}</span></Button>
          <Button size="xs" variant="ghost" data-testid="copy-federation-url-btn" onClick={() => onCopy(buildMbotInviteProtocolUrl(latestInvite.inviteToken), t('federation.copiedInviteUrl'))}><Link2 size={12} aria-hidden="true" /><span>{t('federation.copyInviteUrl')}</span></Button>
        </div>
      </div>
      <div className="mbot-fed-mono-box" data-testid="federation-invite-token-text">{latestInvite.inviteToken}</div>
    </div>
  );
}

function ActiveInvitesList({ invites, busy, onRevoke }: {
  readonly invites: readonly FederationInviteRecord[];
  readonly busy: boolean;
  readonly onRevoke: (inviteId: string) => void;
}) {
  const { t } = useTranslation('partners');
  const active = invites.filter((i) => !i.revokedAt);
  if (active.length === 0) return null;
  return (
    <div className="mbot-fed-stack">
      <span className="mbot-fed-label">{t('federation.activeInvitesCount', { count: active.length })}</span>
      {active.map((inv) => (
        <div key={inv.inviteId} className="mbot-fed-invite-row" data-testid={`federation-invite-row-${inv.inviteId}`}>
          <span>{t('federation.inviteUsageRow', { label: inv.label || t('federation.defaultInviteLabel'), used: inv.usedCount, max: inv.maxUses })}</span>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => onRevoke(inv.inviteId)}><Trash2 size={12} aria-hidden="true" /><span>{t('federation.revoke')}</span></Button>
        </div>
      ))}
    </div>
  );
}

function HostPeerRow({ peer, mountedAgents, busy, onPolicyChange, onKick }: {
  readonly peer: FederationPeerSummary;
  readonly mountedAgents: readonly FederationMountedAgentSummary[];
  readonly busy: boolean;
  readonly onPolicyChange: (peerNodeId: string, policy: CrossNodePolicy) => void;
  readonly onKick: (peerNodeId: string) => void;
}) {
  const { t } = useTranslation('partners');
  const peerAgents = mountedAgents.filter((a) => a.ownerNodeId === peer.peerNodeId);
  return (
    <div className="mbot-fed-peer-item" data-testid={`federation-peer-row-${peer.peerNodeId}`}>
      <div className="mbot-fed-row">
        <span className="mbot-fed-peer-title">
          <span className={`mbot-fed-dot ${peer.online ? 'mbot-fed-dot--online' : 'mbot-fed-dot--offline'}`} aria-hidden="true" />
          <span>{peer.displayName}</span>
          <Badge tone="neutral" size="xs" mono>@{peer.nodeAlias}</Badge>
          <Badge tone={peer.online ? 'ok' : 'neutral'} size="xs">{peer.online ? t('federation.online') : t('federation.offline')}</Badge>
        </span>
        <Button size="xs" variant="ghost" disabled={busy} data-testid={`kick-peer-${peer.peerNodeId}`} onClick={() => onKick(peer.peerNodeId)}><UserX size={12} aria-hidden="true" /><span>{t('federation.kickPeer')}</span></Button>
      </div>
      {peerAgents.length > 0 ? (
        <div className="mbot-fed-badge-wrap">
          {peerAgents.map((a) => <Badge key={`${a.ownerNodeId}:${a.partnerId}`} tone="accent" size="xs">@{a.partnerId}@{peer.nodeAlias}</Badge>)}
        </div>
      ) : <span className="mbot-gs-section__hint">{t('federation.noLocalPartnersMounted')}</span>}
      <div className="mbot-fed-field">
        <span className="mbot-fed-label">{t('federation.crossNodePermissionPolicy')}</span>
        <SegmentedControl<CrossNodePolicy>
          fullWidth size="xs" ariaLabel={t('federation.peerPolicyAria', { name: peer.displayName })} value={peer.crossNodePolicy}
          options={CROSS_NODE_POLICY_OPTIONS.map((opt) => ({ ...opt, disabled: busy }))}
          onChange={(next) => { if (next !== peer.crossNodePolicy) onPolicyChange(peer.peerNodeId, next); }}
        />
      </div>
    </div>
  );
}

function PeerPartnerMountCard({ partners, selectedIds, busy, onToggle, onSync }: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly selectedIds: readonly string[];
  readonly busy: boolean;
  readonly onToggle: (partnerId: string) => void;
  readonly onSync: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-fed-card">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">{t('federation.mountLocalPartnersTitle', { count: selectedIds.length })}</span>
        <Button size="xs" variant="cta" disabled={busy} loading={busy} data-testid="federation-sync-mount-btn" onClick={onSync}>{t('federation.syncMount')}</Button>
      </div>
      {partners.map((p) => (
        <label key={p.partnerId} className="mbot-fed-partner-check">
          <span className="mbot-fed-partner-check__left">
            <input type="checkbox" checked={selectedIds.includes(p.partnerId)} disabled={busy} onChange={() => onToggle(p.partnerId)} />
            <span title={p.partnerId}>{p.name.trim() || p.partnerId}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function PeerRoomControls({ roomState, partners, localNodeId, busy, onMountPartners, onPolicyChange, onLeave }: {
  readonly roomState: FederationRoomState;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly localNodeId?: string;
  readonly busy: boolean;
  readonly onMountPartners: (partnerIds: string[]) => void;
  readonly onPolicyChange: (policy: CrossNodePolicy) => void;
  readonly onLeave: () => void;
}) {
  const { t } = useTranslation('partners');
  const selectable = useMemo(() => filterSelectablePartners(partners), [partners]);
  const initialMounted = useMemo(
    () => roomState.connectionStatus?.mountedPartnerIds ?? (localNodeId ? roomState.mountedAgents.filter((a) => a.ownerNodeId === localNodeId).map((a) => a.partnerId) : []),
    [roomState.connectionStatus?.mountedPartnerIds, roomState.mountedAgents, localNodeId],
  );
  const [selectedIds, setSelectedIds] = useState<readonly string[]>(initialMounted);
  useEffect(() => { setSelectedIds(initialMounted); }, [initialMounted.join(',')]);
  const pill = resolveConnectionPill(roomState.connectionStatus?.state);
  const room = roomState.room!;
  return (
    <div className="mbot-fed-stack" data-testid="federation-peer-view">
      <div className="mbot-fed-card">
        <div className="mbot-fed-row">
          <span className="mbot-fed-peer-title"><Globe size={13} aria-hidden="true" /><span>Host: {room.hostDisplayName || room.hostNodeAlias || room.hostNodeId}</span></span>
          <Badge tone={pill.tone} size="xs" data-testid="federation-peer-status-badge">{pill.label}</Badge>
        </div>
        {roomState.connectionStatus?.lastError ? <div className="mbot-fed-error">{roomState.connectionStatus.lastError}</div> : null}
        <div className="mbot-fed-field">
          <span className="mbot-fed-label">{t('federation.hostWakeTrustPolicy')}</span>
          <SegmentedControl<CrossNodePolicy> fullWidth size="xs" ariaLabel={t('federation.hostWakeTrustPolicy')} value={room.trustPolicy} options={CROSS_NODE_POLICY_OPTIONS.map((opt) => ({ ...opt, disabled: busy }))} onChange={(next) => { if (next !== room.trustPolicy) onPolicyChange(next); }} />
        </div>
      </div>
      <PeerPartnerMountCard partners={selectable} selectedIds={selectedIds} busy={busy} onToggle={(id) => setSelectedIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))} onSync={() => onMountPartners([...selectedIds])} />
      <Button size="sm" variant="danger" disabled={busy} data-testid="federation-leave-room-btn" onClick={onLeave}><LogOut size={13} aria-hidden="true" /><span>{t('federation.leaveRoom')}</span></Button>
    </div>
  );
}

function HostRoomControls({ conversationId, roomState, invites, latestInvite, busyKey, onRunAction, onCopy }: {
  readonly conversationId: string;
  readonly roomState: FederationRoomState | null;
  readonly invites: readonly FederationInviteRecord[];
  readonly latestInvite: CreateFederationInviteResult | null;
  readonly busyKey: string | null;
  readonly onRunAction: (key: string, fn: () => Promise<unknown>, okTitle: string, errTitle: string) => void;
  readonly onCopy: (text: string, toastTitle: string) => void;
}) {
  const { t } = useTranslation('partners');
  const activePeers = (roomState?.peers ?? []).filter((p) => p.status !== 'kicked');
  return (
    <div className="mbot-fed-stack" data-testid="federation-host-view">
      <Button size="sm" variant="secondary" loading={busyKey === 'invite'} disabled={busyKey !== null} data-testid="generate-federation-invite-btn" onClick={() => onRunAction('invite', () => federationStore.generateInvite(conversationId), t('federation.toastInviteGenerated'), t('federation.toastInviteGenerateFailed'))}>
        <ShieldCheck size={14} aria-hidden="true" /><span>{t('federation.generateInvite')}</span>
      </Button>
      <InvitePreviewCard latestInvite={latestInvite} onCopy={onCopy} />
      <ActiveInvitesList invites={invites} busy={busyKey !== null} onRevoke={(id) => onRunAction(`revoke:${id}`, () => federationStore.revokeInvite(conversationId, id), t('federation.toastInviteRevoked'), t('federation.toastInviteRevokeFailed'))} />
      {activePeers.length > 0 ? (
        <div className="mbot-fed-stack">
          <span className="mbot-fed-label">{t('federation.joinedPeersCount', { count: activePeers.length })}</span>
          {activePeers.map((peer) => (
            <HostPeerRow
              key={peer.peerNodeId} peer={peer} mountedAgents={roomState?.mountedAgents ?? []} busy={busyKey !== null}
              onPolicyChange={(peerNodeId, policy) => onRunAction(`policy:${peerNodeId}`, () => federationStore.setTrustPolicy(conversationId, policy, peerNodeId), t('federation.toastPeerPolicyUpdated'), t('federation.toastPolicyUpdateFailed'))}
              onKick={(peerNodeId) => onRunAction(`kick:${peerNodeId}`, () => federationStore.kickPeer(conversationId, peerNodeId), t('federation.toastPeerKicked'), t('federation.toastPeerKickFailed'))}
            />
          ))}
        </div>
      ) : <p className="mbot-gs-section__hint">{t('federation.emptyHostHint')}</p>}
    </div>
  );
}

function useFederationAction() {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const runAction = (key: string, fn: () => Promise<unknown>, okTitle: string, errTitle: string) => {
    setBusyKey(key);
    void fn().then(() => { if (okTitle) showToast({ kind: 'success', title: okTitle }); }).catch((err) => {
      showToast({ kind: 'error', title: errTitle, detail: err instanceof Error ? err.message : String(err) });
    }).finally(() => setBusyKey(null));
  };
  return { busyKey, runAction };
}

export function FederationGroupSection({ conversationId, partners }: FederationGroupSectionProps) {
  const { t } = useTranslation('partners');
  const { identity, loading: idLoading } = useFederationIdentity();
  const { roomState, invites, latestInvite, loading: roomLoading } = useFederationRoom(conversationId);
  const { busyKey, runAction } = useFederationAction();
  const handleCopy = (text: string, toastTitle: string) => {
    void copyTextToClipboard(text).then((ok) => { if (ok) showToast({ kind: 'success', title: toastTitle }); });
  };
  const isPeer = Boolean(roomState?.federated && roomState.room?.role === 'peer');
  return (
    <section className="mbot-gs-section mbot-fed-stack" aria-label={t('federation.sectionAria')} data-testid="group-settings-federation-section">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><Globe size={14} aria-hidden="true" /><span>{t('federation.sectionTitle')}</span></span>
        {roomState?.federated ? <Badge tone="info" size="xs">{isPeer ? t('federation.rolePeer') : t('federation.roleHost')}</Badge> : null}
      </div>
      <NodeIdentityEditor identity={identity} busy={idLoading || busyKey === 'identity'} onSave={(displayName, nodeAlias) => runAction('identity', () => federationStore.saveIdentity({ displayName, nodeAlias }), t('federation.toastIdentityUpdated'), t('federation.toastIdentityUpdateFailed'))} />
      {isPeer && roomState ? (
        <PeerRoomControls
          roomState={roomState} partners={partners} localNodeId={identity?.nodeId} busy={roomLoading || busyKey !== null}
          onMountPartners={(ids) => runAction('mount', () => federationStore.mountPartners(conversationId, ids), t('federation.toastMountSynced'), t('federation.toastMountSyncFailed'))}
          onPolicyChange={(policy) => runAction('policy', () => federationStore.setTrustPolicy(conversationId, policy), t('federation.toastCrossPolicyUpdated'), t('federation.toastPolicyUpdateFailed'))}
          onLeave={() => runAction('leave', () => federationStore.leaveRoom(conversationId), t('federation.toastLeftRoom'), t('federation.toastLeaveRoomFailed'))}
        />
      ) : (
        <HostRoomControls conversationId={conversationId} roomState={roomState} invites={invites} latestInvite={latestInvite} busyKey={busyKey} onRunAction={runAction} onCopy={handleCopy} />
      )}
      <div className="mbot-fed-guest-anchor" data-testid="group-settings-guest-invite-shell">
        <span>{t('federation.guestInviteLabel')}</span>
        <Badge tone="neutral" size="xs">{t('federation.comingSoon')}</Badge>
      </div>
    </section>
  );
}
