/**
 * Purpose: Modal dialog enabling users to join an external MBot federated group chat via invite token/URL.
 * Context: Accessible from Sidebar GroupChatsSection; mounts selected local partners, configures trust policy, and opens the mirrored group.
 * Exports/Usage: Export JoinFederatedGroupDialog and JoinFederatedGroupDialogProps from './JoinFederatedGroupDialog.tsx'.
 * Prerequisites: React 19, ../../api/federationClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./federationStore.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { resolveJoinedConversationId, type CrossNodePolicy } from '../../api/federationClient.ts';
import { Button, Dialog, SegmentedControl, Textarea, showToast } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { parseMbotProtocolUrl } from '../../utils/mbotProtocol.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { CROSS_NODE_POLICY_OPTIONS } from './FederationGroupSection.tsx';
import { federationStore } from './federationStore.ts';
import './federation.css';

export interface JoinFederatedGroupDialogProps {
  readonly open: boolean;
  readonly initialInvite?: string | null;
  readonly onClose: () => void;
  readonly onJoined?: (conversationId: string) => void;
}

export function resolveInviteJoinSource(raw: string): { inviteUrl: string } | { inviteToken: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return { inviteUrl: trimmed };
  }
  const parsed = parseMbotProtocolUrl(trimmed);
  if (parsed?.kind === 'invite') {
    return { inviteToken: parsed.token };
  }
  return { inviteToken: trimmed };
}

function JoinPartnerChecklist({ selectable, selectedIds, submitting, onToggle }: {
  readonly selectable: readonly RegisteredPartnerRecord[];
  readonly selectedIds: readonly string[];
  readonly submitting: boolean;
  readonly onToggle: (partnerId: string) => void;
}) {
  if (selectable.length === 0) {
    return <span className="mbot-gs-section__hint">暂无可挂载的本地伙伴，加入后仍可随时挂载。</span>;
  }
  return (
    <div className="mbot-fed-stack">
      {selectable.map((p) => (
        <label key={p.partnerId} className="mbot-fed-partner-check">
          <span className="mbot-fed-partner-check__left">
            <input
              type="checkbox"
              checked={selectedIds.includes(p.partnerId)}
              disabled={submitting}
              data-testid={`join-mount-partner-${p.partnerId}`}
              onChange={() => onToggle(p.partnerId)}
            />
            <span>{p.name}</span>
            <span className="mbot-fed-partner-check__id">@{p.partnerId}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

async function submitJoinRoomRequest(params: {
  trimmed: string;
  selectedIds: string[];
  trustPolicy: CrossNodePolicy;
  defaultCwd: string;
  onJoined?: (conversationId: string) => void;
}): Promise<void> {
  const payload = {
    ...resolveInviteJoinSource(params.trimmed),
    mountPartnerIds: params.selectedIds,
    trustPolicy: params.trustPolicy,
    ...(params.defaultCwd.trim() ? { cwd: params.defaultCwd.trim() } : {}),
  };
  const result = await federationStore.joinRoom(payload);
  await daemonStore.refreshConversations().catch(() => null);
  const convId = resolveJoinedConversationId(result);
  if (convId) {
    daemonStore.setActiveNav('chat');
    await daemonStore.selectConversation(convId);
    params.onJoined?.(convId);
  }
}

function useJoinFederatedForm(
  open: boolean,
  initialInvite: string | null | undefined,
  onClose: () => void,
  onJoined?: (conversationId: string) => void,
) {
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const [inviteInput, setInviteInput] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [trustPolicy, setTrustPolicy] = useState<CrossNodePolicy>('downgrade_to_ask');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    const seed = initialInvite?.trim();
    if (seed) setInviteInput(seed);
  }, [open, initialInvite]);

  const togglePartner = (partnerId: string) => {
    setSelectedIds((prev) => (prev.includes(partnerId) ? prev.filter((id) => id !== partnerId) : [...prev, partnerId]));
  };

  const handleJoin = async () => {
    const trimmed = inviteInput.trim();
    if (!trimmed) { setErrorMsg('请粘贴跨机邀请码或邀请链接'); return; }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await submitJoinRoomRequest({ trimmed, selectedIds, trustPolicy, defaultCwd, onJoined });
      showToast({ kind: 'success', title: '已加入跨机群聊' });
      setInviteInput('');
      setSelectedIds([]);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return { inviteInput, setInviteInput, selectedIds, togglePartner, trustPolicy, setTrustPolicy, submitting, errorMsg, handleJoin };
}

export function JoinFederatedGroupDialog({ open, initialInvite, onClose, onJoined }: JoinFederatedGroupDialogProps) {
  const partners = useDaemonStore((s) => s.partners);
  const selectable = useMemo(() => filterSelectablePartners(partners), [partners]);
  const form = useJoinFederatedForm(open, initialInvite, onClose, onJoined);

  return (
    <Dialog
      open={open}
      onClose={() => { if (!form.submitting) onClose(); }}
      title="加入跨机群聊"
      description="粘贴对方 MBot 节点生成的邀请码（mbot-fed-v1:...）或邀请链接，并选择要挂载进群的本地伙伴。"
      maxWidth="md"
      footer={(
        <>
          <Button variant="ghost" size="sm" disabled={form.submitting} onClick={onClose}>取消</Button>
          <Button variant="cta" size="sm" loading={form.submitting} disabled={form.submitting || !form.inviteInput.trim()} data-testid="join-federated-submit-btn" onClick={() => void form.handleJoin()}>
            加入并同步群聊
          </Button>
        </>
      )}
    >
      <div className="mbot-fed-stack" data-testid="join-federated-group-dialog">
        <div className="mbot-fed-field">
          <label className="mbot-fed-label" htmlFor="mbot-join-fed-token">邀请码或邀请链接</label>
          <Textarea id="mbot-join-fed-token" rows={3} value={form.inviteInput} placeholder="mbot-fed-v1:...、mbot://invite/... 或 https://host.example.com/?fedInvite=..." data-testid="join-federated-token-input" onChange={(e) => form.setInviteInput(e.target.value)} />
        </div>
        <div className="mbot-fed-field">
          <span className="mbot-fed-label">默认跨机权限策略（保护本机安全）</span>
          <SegmentedControl<CrossNodePolicy> fullWidth size="xs" ariaLabel="默认跨机权限策略" value={form.trustPolicy} options={CROSS_NODE_POLICY_OPTIONS.map((opt) => ({ ...opt, disabled: form.submitting }))} onChange={form.setTrustPolicy} />
        </div>
        <div className="mbot-fed-field">
          <span className="mbot-fed-label">挂载本地伙伴进群（可选，已选 {form.selectedIds.length}）</span>
          <JoinPartnerChecklist selectable={selectable} selectedIds={form.selectedIds} submitting={form.submitting} onToggle={form.togglePartner} />
        </div>
        {form.errorMsg ? <div className="mbot-fed-error" role="alert" data-testid="join-federated-error">{form.errorMsg}</div> : null}
      </div>
    </Dialog>
  );
}
