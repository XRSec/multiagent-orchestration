/**
 * Purpose: Federated MBot-to-MBot group collaboration controls mounted inside GroupSettingsDrawer.
 * Context: Provides node identity editor, host invite/peer/trust controls, and peer connection/partner-mount controls.
 * Exports/Usage: Export FederationGroupSection and FederationGroupSectionProps from './FederationGroupSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./federationStore.ts, ./federation.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { Copy, Globe, Link2, LogOut, ShieldCheck, Trash2, UserX } from 'lucide-react';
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

export const CROSS_NODE_POLICY_OPTIONS: readonly SegmentedOption<CrossNodePolicy>[] = [
  { value: 'downgrade_to_ask', label: '写操作需审批' },
  { value: 'read_only_only', label: '仅只读' },
  { value: 'trust_peer', label: '完全信任' },
];

function resolveConnectionPill(state: PeerConnectionState | undefined): { readonly label: string; readonly tone: 'ok' | 'warn' | 'danger' } {
  if (state === 'connected') return { label: '已连接', tone: 'ok' };
  if (state === 'connecting') return { label: '重连中', tone: 'warn' };
  if (state === 'kicked') return { label: '已被移出', tone: 'danger' };
  return { label: '已断开', tone: 'danger' };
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
  const [nameDraft, setNameDraft] = useState(identity?.displayName ?? '');
  const [aliasDraft, setAliasDraft] = useState(identity?.nodeAlias ?? '');
  useEffect(() => {
    if (identity) { setNameDraft(identity.displayName); setAliasDraft(identity.nodeAlias); }
  }, [identity?.nodeId, identity?.displayName, identity?.nodeAlias]);
  const dirty = isIdentityDirty(identity, nameDraft, aliasDraft);
  return (
    <div className="mbot-fed-card" data-testid="federation-identity-editor">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">本机节点身份</span>
        {identity ? <Badge tone="neutral" size="xs" mono>{identity.nodeId}</Badge> : null}
      </div>
      <div className="mbot-fed-identity-grid">
        <div className="mbot-fed-field">
          <label className="mbot-fed-label" htmlFor="mbot-fed-display-name">节点显示名称</label>
          <Input id="mbot-fed-display-name" size="sm" value={nameDraft} placeholder="例如：XR 的 MacBook" data-testid="federation-identity-display-name" onChange={(e) => setNameDraft(e.target.value)} />
        </div>
        <div className="mbot-fed-field">
          <label className="mbot-fed-label" htmlFor="mbot-fed-node-alias">节点别名 (@alias)</label>
          <Input id="mbot-fed-node-alias" size="sm" value={aliasDraft} placeholder="例如：xr" data-testid="federation-identity-alias" onChange={(e) => setAliasDraft(e.target.value)} />
        </div>
      </div>
      <div className="mbot-fed-row">
        <span className="mbot-gs-section__hint">用于跨机 @partner@alias 区分与消息署名</span>
        <Button size="xs" variant="secondary" disabled={busy || !dirty} loading={busy} data-testid="federation-identity-save" onClick={() => onSave(nameDraft.trim(), aliasDraft.trim())}>保存身份</Button>
      </div>
    </div>
  );
}

function InvitePreviewCard({ latestInvite, onCopy }: {
  readonly latestInvite: CreateFederationInviteResult | null;
  readonly onCopy: (text: string, label: string) => void;
}) {
  if (!latestInvite) return null;
  return (
    <div className="mbot-fed-card" data-testid="federation-invite-preview">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">跨机邀请码（发给对方 MBot 加入）</span>
        <div className="mbot-fed-badge-wrap">
          <Button size="xs" variant="secondary" data-testid="copy-federation-token-btn" onClick={() => onCopy(latestInvite.inviteToken, '邀请码')}><Copy size={12} aria-hidden="true" /><span>复制邀请码</span></Button>
          <Button size="xs" variant="ghost" data-testid="copy-federation-url-btn" onClick={() => onCopy(buildMbotInviteProtocolUrl(latestInvite.inviteToken), 'mbot:// 邀请链接')}><Link2 size={12} aria-hidden="true" /><span>复制 mbot:// 链接</span></Button>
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
  const active = invites.filter((i) => !i.revokedAt);
  if (active.length === 0) return null;
  return (
    <div className="mbot-fed-stack">
      <span className="mbot-fed-label">有效邀请 ({active.length})</span>
      {active.map((inv) => (
        <div key={inv.inviteId} className="mbot-fed-invite-row" data-testid={`federation-invite-row-${inv.inviteId}`}>
          <span>{inv.label || '跨机群邀请'} · 已用 {inv.usedCount}/{inv.maxUses}</span>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => onRevoke(inv.inviteId)}><Trash2 size={12} aria-hidden="true" /><span>撤销</span></Button>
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
  const peerAgents = mountedAgents.filter((a) => a.ownerNodeId === peer.peerNodeId);
  return (
    <div className="mbot-fed-peer-item" data-testid={`federation-peer-row-${peer.peerNodeId}`}>
      <div className="mbot-fed-row">
        <span className="mbot-fed-peer-title">
          <span className={`mbot-fed-dot ${peer.online ? 'mbot-fed-dot--online' : 'mbot-fed-dot--offline'}`} aria-hidden="true" />
          <span>{peer.displayName}</span>
          <Badge tone="neutral" size="xs" mono>@{peer.nodeAlias}</Badge>
          <Badge tone={peer.online ? 'ok' : 'neutral'} size="xs">{peer.online ? '在线' : '离线'}</Badge>
        </span>
        <Button size="xs" variant="ghost" disabled={busy} data-testid={`kick-peer-${peer.peerNodeId}`} onClick={() => onKick(peer.peerNodeId)}><UserX size={12} aria-hidden="true" /><span>踢出</span></Button>
      </div>
      {peerAgents.length > 0 ? (
        <div className="mbot-fed-badge-wrap">
          {peerAgents.map((a) => <Badge key={`${a.ownerNodeId}:${a.partnerId}`} tone="accent" size="xs">@{a.partnerId}@{peer.nodeAlias}</Badge>)}
        </div>
      ) : <span className="mbot-gs-section__hint">暂未挂载本地伙伴</span>}
      <div className="mbot-fed-field">
        <span className="mbot-fed-label">跨机执行权限策略</span>
        <SegmentedControl<CrossNodePolicy>
          fullWidth size="xs" ariaLabel={`${peer.displayName} 跨机权限策略`} value={peer.crossNodePolicy}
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
  return (
    <div className="mbot-fed-card">
      <div className="mbot-fed-row">
        <span className="mbot-fed-label">挂载本地伙伴到此跨机群 ({selectedIds.length})</span>
        <Button size="xs" variant="cta" disabled={busy} loading={busy} data-testid="federation-sync-mount-btn" onClick={onSync}>同步挂载</Button>
      </div>
      {partners.map((p) => (
        <label key={p.partnerId} className="mbot-fed-partner-check">
          <span className="mbot-fed-partner-check__left">
            <input type="checkbox" checked={selectedIds.includes(p.partnerId)} disabled={busy} onChange={() => onToggle(p.partnerId)} />
            <span>{p.name}</span>
            <span className="mbot-fed-partner-check__id">@{p.partnerId}</span>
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
          <span className="mbot-fed-label">对 Host 唤醒的信任策略</span>
          <SegmentedControl<CrossNodePolicy> fullWidth size="xs" ariaLabel="对 Host 唤醒的信任策略" value={room.trustPolicy} options={CROSS_NODE_POLICY_OPTIONS.map((opt) => ({ ...opt, disabled: busy }))} onChange={(next) => { if (next !== room.trustPolicy) onPolicyChange(next); }} />
        </div>
      </div>
      <PeerPartnerMountCard partners={selectable} selectedIds={selectedIds} busy={busy} onToggle={(id) => setSelectedIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))} onSync={() => onMountPartners([...selectedIds])} />
      <Button size="sm" variant="danger" disabled={busy} data-testid="federation-leave-room-btn" onClick={onLeave}><LogOut size={13} aria-hidden="true" /><span>退出跨机群</span></Button>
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
  readonly onCopy: (text: string, label: string) => void;
}) {
  const activePeers = (roomState?.peers ?? []).filter((p) => p.status !== 'kicked');
  return (
    <div className="mbot-fed-stack" data-testid="federation-host-view">
      <Button size="sm" variant="secondary" loading={busyKey === 'invite'} disabled={busyKey !== null} data-testid="generate-federation-invite-btn" onClick={() => onRunAction('invite', () => federationStore.generateInvite(conversationId), '已生成跨机邀请码', '生成跨机邀请码失败')}>
        <ShieldCheck size={14} aria-hidden="true" /><span>生成跨机邀请码</span>
      </Button>
      <InvitePreviewCard latestInvite={latestInvite} onCopy={onCopy} />
      <ActiveInvitesList invites={invites} busy={busyKey !== null} onRevoke={(id) => onRunAction(`revoke:${id}`, () => federationStore.revokeInvite(conversationId, id), '已撤销邀请', '撤销邀请失败')} />
      {activePeers.length > 0 ? (
        <div className="mbot-fed-stack">
          <span className="mbot-fed-label">已加入 Peer 节点 ({activePeers.length})</span>
          {activePeers.map((peer) => (
            <HostPeerRow
              key={peer.peerNodeId} peer={peer} mountedAgents={roomState?.mountedAgents ?? []} busy={busyKey !== null}
              onPolicyChange={(peerNodeId, policy) => onRunAction(`policy:${peerNodeId}`, () => federationStore.setTrustPolicy(conversationId, policy, peerNodeId), '已更新节点权限策略', '更新权限策略失败')}
              onKick={(peerNodeId) => onRunAction(`kick:${peerNodeId}`, () => federationStore.kickPeer(conversationId, peerNodeId), '已移除 Peer 节点', '移除节点失败')}
            />
          ))}
        </div>
      ) : <p className="mbot-gs-section__hint">生成邀请码发给另一台 MBot，双方 Agent 即可在同一群内跨机协作。</p>}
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
  const { identity, loading: idLoading } = useFederationIdentity();
  const { roomState, invites, latestInvite, loading: roomLoading } = useFederationRoom(conversationId);
  const { busyKey, runAction } = useFederationAction();
  const handleCopy = (text: string, label: string) => {
    const title = label.startsWith('mbot://') ? `已复制 ${label}` : `已复制${label}`;
    void copyTextToClipboard(text).then((ok) => { if (ok) showToast({ kind: 'success', title }); });
  };
  const isPeer = Boolean(roomState?.federated && roomState.room?.role === 'peer');
  return (
    <section className="mbot-gs-section mbot-fed-stack" aria-label="跨机互联协作" data-testid="group-settings-federation-section">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><Globe size={14} aria-hidden="true" /><span>跨机互联协作 (MBot Mesh)</span></span>
        {roomState?.federated ? <Badge tone="info" size="xs">{isPeer ? 'Peer 节点' : 'Host 主群'}</Badge> : null}
      </div>
      <NodeIdentityEditor identity={identity} busy={idLoading || busyKey === 'identity'} onSave={(displayName, nodeAlias) => runAction('identity', () => federationStore.saveIdentity({ displayName, nodeAlias }), '节点身份已更新', '更新节点身份失败')} />
      {isPeer && roomState ? (
        <PeerRoomControls
          roomState={roomState} partners={partners} localNodeId={identity?.nodeId} busy={roomLoading || busyKey !== null}
          onMountPartners={(ids) => runAction('mount', () => federationStore.mountPartners(conversationId, ids), '已同步挂载伙伴', '同步挂载失败')}
          onPolicyChange={(policy) => runAction('policy', () => federationStore.setTrustPolicy(conversationId, policy), '跨机权限策略已更新', '更新策略失败')}
          onLeave={() => runAction('leave', () => federationStore.leaveRoom(conversationId), '已退出跨机群', '退出跨机群失败')}
        />
      ) : (
        <HostRoomControls conversationId={conversationId} roomState={roomState} invites={invites} latestInvite={latestInvite} busyKey={busyKey} onRunAction={runAction} onCopy={handleCopy} />
      )}
      <div className="mbot-fed-guest-anchor" data-testid="group-settings-guest-invite-shell">
        <span>外部访客邀请（免 Daemon 浏览器访客）</span>
        <Badge tone="neutral" size="xs">即将支持</Badge>
      </div>
    </section>
  );
}
