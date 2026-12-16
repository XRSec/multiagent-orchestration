/**
 * Purpose: Phase 3 scoped single-group guest invite generator and active invite list with usage count and one-click revocation.
 * Context: Rendered inside RemoteAuthPanel; allows issuing read_only or collaborator invite links scoped to one conversationId.
 * Exports/Usage: Export GroupGuestInviteSection and GroupGuestInviteSectionProps from './GroupGuestInviteSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../api/remoteAuthClient.ts, ../../../components/ui/index.ts, ../../../store/daemonStore.ts.
 */
import { useEffect, useState } from 'react';
import { Check, Copy, Link2, RefreshCw, Trash2, Users } from 'lucide-react';
import { createGroupInvite, listGroupInvites, revokeGroupInvite } from '../../../api/remoteAuthClient.ts';
import { Badge, Button, Input, SegmentedControl, showToast } from '../../../components/ui/index.ts';
import { useDaemonStore } from '../../../store/daemonStore.ts';
import type { ConversationRecord, CreateGroupInviteInput, GroupInviteIssueResponse, GroupInviteRole, GroupInviteSummary } from '../../../types/index.ts';
import { copyTextToClipboard } from '../../../utils/clipboard.ts';
import { formatSessionTimestamp } from './remoteAccessModel.ts';

export interface GroupGuestInviteSectionProps {
  readonly daemonBaseUrl?: string;
  readonly conversations?: readonly ConversationRecord[];
  readonly initialInvites?: readonly GroupInviteSummary[];
  readonly initialIssued?: GroupInviteIssueResponse | null;
  readonly onCreateInvite?: (input: CreateGroupInviteInput) => Promise<GroupInviteIssueResponse>;
  readonly onRevokeInvite?: (inviteId: string) => Promise<void>;
}

const ROLE_OPTIONS = [
  { value: 'read_only' as const, label: '只读访客' },
  { value: 'collaborator' as const, label: '协作访客' },
];

function parsePositiveInt(raw: string, fallback: number, min: number, max: number): number {
  const num = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : fallback;
}

function InviteFormControls(props: {
  readonly groups: readonly ConversationRecord[];
  readonly conversationId: string;
  readonly role: GroupInviteRole;
  readonly ttlMinutes: string;
  readonly maxUses: string;
  readonly label: string;
  readonly busy: boolean;
  readonly onConversationIdChange: (next: string) => void;
  readonly onRoleChange: (next: GroupInviteRole) => void;
  readonly onTtlChange: (next: string) => void;
  readonly onMaxUsesChange: (next: string) => void;
  readonly onLabelChange: (next: string) => void;
  readonly onCreate: () => void;
}) {
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <div className="mbot-remote-row__title-line">
          <Users size={14} aria-hidden="true" />
          <span className="mbot-remote-row__title">单群限权访客邀请</span>
        </div>
        <span className="mbot-remote-row__sub">生成仅限访问指定群聊的邀请链接（只读访客仅可查看，协作访客可发言与旁白提问）。</span>
      </div>
      <div className="mbot-remote-form-grid">
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">目标群聊</span>
          {props.groups.length > 0 ? (
            <select
              className="mbot-input mbot-input--sm" data-testid="guest-invite-conversation-select"
              value={props.groups.some((g) => g.id === props.conversationId) ? props.conversationId : ''}
              onChange={(e) => { if (e.target.value) props.onConversationIdChange(e.target.value); }}
            >
              <option value="">请选择目标群聊</option>
              {props.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.members.length > 0 ? `${g.title}（${g.members.length} 人）` : g.title}
                </option>
              ))}
            </select>
          ) : (
            <Input size="sm" placeholder="暂无可用群聊，可手动输入群聊 ID" value={props.conversationId} data-testid="guest-invite-conversation-input" onChange={(e) => props.onConversationIdChange(e.target.value)} />
          )}
        </label>
        <div className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">访客权限角色</span>
          <SegmentedControl size="sm" ariaLabel="访客权限角色" options={ROLE_OPTIONS} value={props.role} onChange={props.onRoleChange} />
        </div>
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">有效期（分钟，5–43200）</span>
          <Input size="sm" type="number" min={5} max={43200} value={props.ttlMinutes} data-testid="guest-invite-ttl-input" onChange={(e) => props.onTtlChange(e.target.value)} />
        </label>
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">最大使用次数（1–100）</span>
          <Input size="sm" type="number" min={1} max={100} value={props.maxUses} data-testid="guest-invite-max-uses-input" onChange={(e) => props.onMaxUsesChange(e.target.value)} />
        </label>
      </div>
      <div className="mbot-remote-inline-row">
        <Input size="sm" placeholder="备注标签（可选）" value={props.label} data-testid="guest-invite-label-input" onChange={(e) => props.onLabelChange(e.target.value)} />
        <Button type="button" variant="secondary" size="sm" loading={props.busy} data-testid="guest-invite-create-btn" onClick={props.onCreate}>
          <Link2 size={13} aria-hidden="true" /><span>生成限权邀请链接</span>
        </Button>
      </div>
    </div>
  );
}

function IssuedInviteLinkBox({ issued, copied, onCopy }: { readonly issued: GroupInviteIssueResponse; readonly copied: boolean; readonly onCopy: (url: string) => void }) {
  const displayLink = issued.inviteUrl ?? issued.invitePath;
  return (
    <div className="mbot-remote-row">
      <div className="mbot-remote-url-box" data-testid="guest-invite-created-result" style={{ width: '100%' }}>
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__sub">
            限权邀请链接（{issued.invite.role === 'collaborator' ? '协作访客' : '只读访客'} · 有效期至 {formatSessionTimestamp(issued.invite.expiresAt)}）
          </span>
          <span className="mbot-remote-mono">{displayLink}</span>
        </div>
        <Button type="button" variant="secondary" size="xs" data-testid="copy-guest-invite-link-btn" onClick={() => onCopy(displayLink)}>
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制链接'}</span>
        </Button>
      </div>
    </div>
  );
}

function ActiveInvitesList(props: {
  readonly invites: readonly GroupInviteSummary[];
  readonly conversations: readonly ConversationRecord[];
  readonly loading: boolean;
  readonly revokingId: string | null;
  readonly onRefresh: () => void;
  readonly onRevoke: (id: string) => void;
}) {
  const resolveTitle = (id: string) => {
    const match = props.conversations.find((c) => c.id === id);
    return match?.title?.trim() || id;
  };
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">有效访客邀请 ({props.invites.length})</span>
        <Button type="button" variant="ghost" size="xs" loading={props.loading} onClick={props.onRefresh}>
          <RefreshCw size={12} aria-hidden="true" /><span>刷新</span>
        </Button>
      </div>
      {props.invites.length === 0 ? <span className="mbot-remote-empty">当前暂无有效单群访客邀请。</span> : (
        <div className="mbot-remote-session-list" data-testid="guest-invites-list">
          {props.invites.map((invite) => (
            <div key={invite.id} className="mbot-remote-session-item" data-testid={`guest-invite-${invite.id}`}>
              <div className="mbot-remote-session-item__info">
                <div className="mbot-remote-row__title-line">
                  <Badge tone={invite.role === 'collaborator' ? 'accent' : 'info'} size="xs">{invite.role === 'collaborator' ? '协作访客' : '只读访客'}</Badge>
                  <span className="mbot-remote-row__title" title={invite.conversationId}>{resolveTitle(invite.conversationId)}</span>
                  {invite.label ? <Badge tone="neutral" size="xs">{invite.label}</Badge> : null}
                </div>
                <span className="mbot-remote-row__sub">已使用 {invite.usedCount}/{invite.maxUses} 次 · 有效期至 {formatSessionTimestamp(invite.expiresAt)}</span>
              </div>
              <Button type="button" variant="secondary" size="xs" loading={props.revokingId === invite.id} data-testid={`revoke-invite-${invite.id}`} onClick={() => props.onRevoke(invite.id)}>
                <Trash2 size={12} aria-hidden="true" /><span>吊销</span>
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function useGroupGuestInvitesState(props: GroupGuestInviteSectionProps, baseUrl: string, defaultConvId: string) {
  const [conversationId, setConversationId] = useState(defaultConvId);
  const [role, setRole] = useState<GroupInviteRole>('read_only');
  const [ttlMinutes, setTtlMinutes] = useState('1440');
  const [maxUses, setMaxUses] = useState('1');
  const [label, setLabel] = useState('');
  const [invites, setInvites] = useState<GroupInviteSummary[]>(() => [...(props.initialInvites ?? [])]);
  const [issued, setIssued] = useState<GroupInviteIssueResponse | null>(props.initialIssued ?? null);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refreshInvites = async () => {
    setLoading(true);
    try { setInvites(await listGroupInvites(baseUrl)); } catch { /* Keep existing list when offline. */ } finally { setLoading(false); }
  };
  useEffect(() => { if (props.initialInvites === undefined) void refreshInvites(); }, [baseUrl]);
  const handleCreate = async () => {
    if (!conversationId.trim()) { setError('请选择目标群聊。'); return; }
    setCreating(true); setError(null);
    const input: CreateGroupInviteInput = {
      conversationId: conversationId.trim(), role,
      ttlMinutes: parsePositiveInt(ttlMinutes, 1440, 5, 43_200),
      maxUses: parsePositiveInt(maxUses, 1, 1, 100), ...(label.trim() ? { label: label.trim() } : {}),
    };
    try {
      const next = props.onCreateInvite ? await props.onCreateInvite(input) : await createGroupInvite(baseUrl, input);
      setIssued(next); setCopied(false); setInvites((prev) => [next.invite, ...prev]);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setCreating(false); }
  };
  const handleRevoke = async (id: string) => {
    setRevokingId(id);
    try {
      if (props.onRevokeInvite) await props.onRevokeInvite(id); else await revokeGroupInvite(baseUrl, id);
      setInvites((prev) => prev.filter((item) => item.id !== id));
      showToast({ kind: 'success', title: '已吊销访客邀请' });
    } catch (err) { showToast({ kind: 'error', title: '吊销失败', detail: err instanceof Error ? err.message : String(err) }); } finally { setRevokingId(null); }
  };
  return {
    conversationId, setConversationId, role, setRole, ttlMinutes, setTtlMinutes, maxUses, setMaxUses, label, setLabel,
    invites, issued, copied, setCopied, loading, creating, revokingId, error, refreshInvites, handleCreate, handleRevoke,
  };
}

export function GroupGuestInviteSection(props: GroupGuestInviteSectionProps) {
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const storeConversations = useDaemonStore((s) => s.conversations);
  const baseUrl = props.daemonBaseUrl ?? storeBaseUrl;
  const conversations = props.conversations ?? storeConversations;
  const groups = conversations.filter((c) => c.kind === 'group' && !c.trashedAt && !c.archivedAt);
  const s = useGroupGuestInvitesState(props, baseUrl, groups[0]?.id ?? '');

  return (
    <section className="mbot-remote-group" aria-label="单群外部访客邀请" data-testid="group-guest-invite-section">
      <h3 className="mbot-remote-group__title">单群外部访客邀请</h3>
      <div className="mbot-remote-list">
        <InviteFormControls
          groups={groups} conversationId={s.conversationId} role={s.role} ttlMinutes={s.ttlMinutes} maxUses={s.maxUses}
          label={s.label} busy={s.creating} onConversationIdChange={s.setConversationId} onRoleChange={s.setRole}
          onTtlChange={s.setTtlMinutes} onMaxUsesChange={s.setMaxUses} onLabelChange={s.setLabel} onCreate={() => void s.handleCreate()}
        />
        {s.error ? <div className="mbot-remote-row"><div className="mbot-remote-error" role="alert">{s.error}</div></div> : null}
        {s.issued ? <IssuedInviteLinkBox issued={s.issued} copied={s.copied} onCopy={(link) => { void copyTextToClipboard(link).then((ok) => { if (ok) { s.setCopied(true); showToast({ kind: 'success', title: '已复制限权邀请链接' }); } }); }} /> : null}
        <ActiveInvitesList invites={s.invites} conversations={conversations} loading={s.loading} revokingId={s.revokingId} onRefresh={() => void s.refreshInvites()} onRevoke={(id) => void s.handleRevoke(id)} />
      </div>
    </section>
  );
}
