/**
 * Purpose: Phase 3 scoped single-group guest invite generator and active invite list with usage count and one-click revocation.
 * Context: Rendered inside RemoteAuthPanel; allows issuing read_only or collaborator invite links scoped to one conversationId.
 * Exports/Usage: Export GroupGuestInviteSection and GroupGuestInviteSectionProps from './GroupGuestInviteSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../api/remoteAuthClient.ts, ../../../components/ui/index.ts, ../../../store/daemonStore.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Link2, RefreshCw, Trash2, Users } from 'lucide-react';
import { createGroupInvite, listGroupInvites, revokeGroupInvite } from '../../../api/remoteAuthClient.ts';
import { Badge, Button, Input, SegmentedControl, showToast } from '../../../components/ui/index.ts';
import { i18n } from '../../../i18n/index.ts';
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

function parsePositiveInt(raw: string, fallback: number, min: number, max: number): number {
  const num = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : fallback;
}

function TargetGroupSelector(props: {
  readonly groups: readonly ConversationRecord[];
  readonly conversationId: string;
  readonly onChange: (next: string) => void;
}) {
  const { t } = useTranslation('settings');
  if (props.groups.length === 0) {
    return (
      <Input size="sm" placeholder={t('remote.guestInvite.manualGroupPlaceholder')} value={props.conversationId} data-testid="guest-invite-conversation-input" onChange={(e) => props.onChange(e.target.value)} />
    );
  }
  return (
    <select
      className="mbot-input mbot-input--sm" data-testid="guest-invite-conversation-select"
      value={props.groups.some((g) => g.id === props.conversationId) ? props.conversationId : ''}
      onChange={(e) => { if (e.target.value) props.onChange(e.target.value); }}
    >
      <option value="">{t('remote.guestInvite.selectGroupPlaceholder')}</option>
      {props.groups.map((g) => (
        <option key={g.id} value={g.id}>
          {g.members.length > 0 ? t('remote.guestInvite.groupOptionWithCount', { title: g.title, count: g.members.length }) : g.title}
        </option>
      ))}
    </select>
  );
}

function InviteFormGrid(props: {
  readonly groups: readonly ConversationRecord[];
  readonly conversationId: string;
  readonly role: GroupInviteRole;
  readonly ttlMinutes: string;
  readonly maxUses: string;
  readonly onConversationIdChange: (next: string) => void;
  readonly onRoleChange: (next: GroupInviteRole) => void;
  readonly onTtlChange: (next: string) => void;
  readonly onMaxUsesChange: (next: string) => void;
}) {
  const { t } = useTranslation('settings');
  const roleOptions = [
    { value: 'read_only' as const, label: t('remote.guestInvite.roleReadonly') },
    { value: 'collaborator' as const, label: t('remote.guestInvite.roleCollab') },
  ];
  return (
    <div className="mbot-remote-form-grid">
      <label className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">{t('remote.guestInvite.targetGroupLabel')}</span>
        <TargetGroupSelector groups={props.groups} conversationId={props.conversationId} onChange={props.onConversationIdChange} />
      </label>
      <div className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">{t('remote.guestInvite.roleLabel')}</span>
        <SegmentedControl size="sm" ariaLabel={t('remote.guestInvite.roleLabel')} options={roleOptions} value={props.role} onChange={props.onRoleChange} />
      </div>
      <label className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">{t('remote.guestInvite.ttlLabel')}</span>
        <Input size="sm" type="number" min={5} max={43200} value={props.ttlMinutes} data-testid="guest-invite-ttl-input" onChange={(e) => props.onTtlChange(e.target.value)} />
      </label>
      <label className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">{t('remote.guestInvite.maxUsesLabel')}</span>
        <Input size="sm" type="number" min={1} max={100} value={props.maxUses} data-testid="guest-invite-max-uses-input" onChange={(e) => props.onMaxUsesChange(e.target.value)} />
      </label>
    </div>
  );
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
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <div className="mbot-remote-row__title-line"><Users size={14} aria-hidden="true" /><span className="mbot-remote-row__title">{t('remote.guestInvite.formTitle')}</span></div>
        <span className="mbot-remote-row__sub">{t('remote.guestInvite.formSub')}</span>
      </div>
      <InviteFormGrid
        groups={props.groups} conversationId={props.conversationId} role={props.role}
        ttlMinutes={props.ttlMinutes} maxUses={props.maxUses}
        onConversationIdChange={props.onConversationIdChange} onRoleChange={props.onRoleChange}
        onTtlChange={props.onTtlChange} onMaxUsesChange={props.onMaxUsesChange}
      />
      <div className="mbot-remote-inline-row">
        <Input size="sm" placeholder={t('remote.guestInvite.notePlaceholder')} value={props.label} data-testid="guest-invite-label-input" onChange={(e) => props.onLabelChange(e.target.value)} />
        <Button type="button" variant="secondary" size="sm" loading={props.busy} data-testid="guest-invite-create-btn" onClick={props.onCreate}>
          <Link2 size={13} aria-hidden="true" /><span>{t('remote.guestInvite.generateBtn')}</span>
        </Button>
      </div>
    </div>
  );
}

function IssuedInviteLinkBox({ issued, copied, onCopy }: { readonly issued: GroupInviteIssueResponse; readonly copied: boolean; readonly onCopy: (url: string) => void }) {
  const { t } = useTranslation('settings');
  const displayLink = issued.inviteUrl ?? issued.invitePath;
  const roleText = issued.invite.role === 'collaborator' ? t('remote.guestInvite.roleCollab') : t('remote.guestInvite.roleReadonly');
  return (
    <div className="mbot-remote-row">
      <div className="mbot-remote-url-box" data-testid="guest-invite-created-result" style={{ width: '100%' }}>
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__sub">
            {t('remote.guestInvite.linkSummary', { role: roleText, expiresAt: formatSessionTimestamp(issued.invite.expiresAt) })}
          </span>
          <span className="mbot-remote-mono">{displayLink}</span>
        </div>
        <Button type="button" variant="secondary" size="xs" data-testid="copy-guest-invite-link-btn" onClick={() => onCopy(displayLink)}>
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? t('remote.guestInvite.copiedBtn') : t('remote.guestInvite.copyLinkBtn')}</span>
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
  const { t } = useTranslation('settings');
  const resolveTitle = (id: string) => {
    const match = props.conversations.find((c) => c.id === id);
    return match?.title?.trim() || id;
  };
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">{t('remote.guestInvite.activeListTitle', { count: props.invites.length })}</span>
        <Button type="button" variant="ghost" size="xs" loading={props.loading} onClick={props.onRefresh}>
          <RefreshCw size={12} aria-hidden="true" /><span>{t('remote.guestInvite.refreshBtn')}</span>
        </Button>
      </div>
      {props.invites.length === 0 ? <span className="mbot-remote-empty">{t('remote.guestInvite.empty')}</span> : (
        <div className="mbot-remote-session-list" data-testid="guest-invites-list">
          {props.invites.map((invite) => (
            <div key={invite.id} className="mbot-remote-session-item" data-testid={`guest-invite-${invite.id}`}>
              <div className="mbot-remote-session-item__info">
                <div className="mbot-remote-row__title-line">
                  <Badge tone={invite.role === 'collaborator' ? 'accent' : 'info'} size="xs">{invite.role === 'collaborator' ? t('remote.guestInvite.roleCollab') : t('remote.guestInvite.roleReadonly')}</Badge>
                  <span className="mbot-remote-row__title" title={invite.conversationId}>{resolveTitle(invite.conversationId)}</span>
                  {invite.label ? <Badge tone="neutral" size="xs">{invite.label}</Badge> : null}
                </div>
                <span className="mbot-remote-row__sub">{t('remote.guestInvite.usedCount', { used: invite.usedCount, max: invite.maxUses, expiresAt: formatSessionTimestamp(invite.expiresAt) })}</span>
              </div>
              <Button type="button" variant="secondary" size="xs" loading={props.revokingId === invite.id} data-testid={`revoke-invite-${invite.id}`} onClick={() => props.onRevoke(invite.id)}>
                <Trash2 size={12} aria-hidden="true" /><span>{t('remote.guestInvite.revokeBtn')}</span>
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
    if (!conversationId.trim()) { setError(i18n.t('settings:remote.guestInvite.selectGroupErr')); return; }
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
      showToast({ kind: 'success', title: i18n.t('settings:remote.guestInvite.revokedToast') });
    } catch (err) { showToast({ kind: 'error', title: i18n.t('settings:remote.guestInvite.revokeFailToast'), detail: err instanceof Error ? err.message : String(err) }); } finally { setRevokingId(null); }
  };
  return {
    conversationId, setConversationId, role, setRole, ttlMinutes, setTtlMinutes, maxUses, setMaxUses, label, setLabel,
    invites, issued, copied, setCopied, loading, creating, revokingId, error, refreshInvites, handleCreate, handleRevoke,
  };
}

export function GroupGuestInviteSection(props: GroupGuestInviteSectionProps) {
  const { t } = useTranslation('settings');
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const storeConversations = useDaemonStore((s) => s.conversations);
  const baseUrl = props.daemonBaseUrl ?? storeBaseUrl;
  const conversations = props.conversations ?? storeConversations;
  const groups = conversations.filter((c) => c.kind === 'group' && !c.trashedAt && !c.archivedAt);
  const s = useGroupGuestInvitesState(props, baseUrl, groups[0]?.id ?? '');

  return (
    <section className="mbot-remote-group" aria-label={t('remote.guestInvite.ariaLabel')} data-testid="group-guest-invite-section">
      <h3 className="mbot-remote-group__title">{t('remote.guestInvite.title')}</h3>
      <div className="mbot-remote-list">
        <InviteFormControls
          groups={groups} conversationId={s.conversationId} role={s.role} ttlMinutes={s.ttlMinutes} maxUses={s.maxUses}
          label={s.label} busy={s.creating} onConversationIdChange={s.setConversationId} onRoleChange={s.setRole}
          onTtlChange={s.setTtlMinutes} onMaxUsesChange={s.setMaxUses} onLabelChange={s.setLabel} onCreate={() => void s.handleCreate()}
        />
        {s.error ? <div className="mbot-remote-row"><div className="mbot-remote-error" role="alert">{s.error}</div></div> : null}
        {s.issued ? <IssuedInviteLinkBox issued={s.issued} copied={s.copied} onCopy={(link) => { void copyTextToClipboard(link).then((ok) => { if (ok) { s.setCopied(true); showToast({ kind: 'success', title: t('remote.guestInvite.copyLinkToast') }); } }); }} /> : null}
        <ActiveInvitesList invites={s.invites} conversations={conversations} loading={s.loading} revokingId={s.revokingId} onRefresh={() => void s.refreshInvites()} onRevoke={(id) => void s.handleRevoke(id)} />
      </div>
    </section>
  );
}
