/**
 * Purpose: Responsive slide-over GroupSettingsDrawer for group title, replyMode, members/lead roles, read-only workflow overview, distill mode, and blackboard shortcut.
 * Context: Opened from ConversationHeaderBar only when conversation.kind === 'group'; strictly contains zero workflow config forms.
 * Exports/Usage: Export GroupSettingsDrawer and GroupSettingsDrawerProps from './GroupSettingsDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/workspaceHubStore.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch, Layers, Sparkles, UserMinus, Users, X } from 'lucide-react';
import { Badge, Button, Drawer, Input, SegmentedControl, Switch, showToast, type SegmentedOption } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ConversationDistillMode,
  ConversationMemberRecord,
  ConversationRecord,
  GroupReplyMode,
  GroupWorkflowDefinition,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { AvatarPickerDialog, EntityAvatar, GroupAvatar } from '../avatar/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import { ConversationNotificationSection } from './ConversationNotificationSection.tsx';
import { FederationGroupSection } from '../federation/FederationGroupSection.tsx';
import { GroupMemberPicker } from './GroupMemberPicker.tsx';
import { GroupSettingsDangerZone } from './GroupSettingsDangerZone.tsx';
import { extractGroupExtraDirs, GroupWorkspaceDirsSection } from './GroupWorkspaceDirsSection.tsx';
import './groupSettings.css';

export interface GroupSettingsDrawerProps {
  open: boolean;
  conversation: ConversationRecord;
  onClose: () => void;
  partners?: readonly RegisteredPartnerRecord[];
  docked?: boolean;
}

type GroupUiReplyMode = 'lead' | 'mentioned';

async function runGroupMutation(
  setBusyKey: (key: string | null) => void,
  key: string,
  task: () => Promise<unknown>,
  okTitle: string,
  errTitle: string,
): Promise<void> {
  setBusyKey(key);
  try {
    await task();
    showToast({ kind: 'success', title: okTitle });
  } catch (err) {
    showToast({ kind: 'error', title: errTitle, detail: err instanceof Error ? err.message : String(err) });
  } finally {
    setBusyKey(null);
  }
}

function GroupAvatarRow(props: {
  conversation: ConversationRecord; partners: readonly RegisteredPartnerRecord[]; busyAvatar: boolean;
  onOpenPicker: () => void; onResetAvatar: () => void;
}) {
  const { t } = useTranslation('chat');
  const hasCustomAvatar = Boolean(typeof props.conversation.meta?.avatar === 'string' && props.conversation.meta.avatar.trim());
  return (
    <div className="mbot-avatar-field-row">
      <div className="mbot-avatar-field-row__identity">
        <GroupAvatar conversation={props.conversation} partners={props.partners} size="lg" />
        <div className="mbot-avatar-field-row__meta">
          <span className="mbot-avatar-field-row__title">{t('groupSettings.avatarTitle')}</span>
          <span className="mbot-avatar-field-row__hint">{hasCustomAvatar ? t('groupSettings.avatarCustom') : t('groupSettings.avatarDefault')}</span>
        </div>
      </div>
      <div className="mbot-avatar-field-row__actions">
        {hasCustomAvatar ? (
          <Button variant="ghost" size="xs" disabled={props.busyAvatar} data-testid="group-settings-reset-avatar" onClick={props.onResetAvatar}>{t('groupSettings.resetAvatar')}</Button>
        ) : null}
        <Button variant="secondary" size="xs" disabled={props.busyAvatar} data-testid="group-settings-change-avatar" onClick={props.onOpenPicker}>{t('groupSettings.changeAvatar')}</Button>
      </div>
    </div>
  );
}

function GroupBasicSection(props: {
  conversation: ConversationRecord; partners: readonly RegisteredPartnerRecord[]; titleDraft: string; originalTitle: string;
  cwd: string; extraDirs: readonly string[]; copiedCwd: boolean; busyTitle: boolean; busyExtraDirs: boolean; busyAvatar: boolean;
  onTitleChange: (next: string) => void; onSaveTitle: () => void; onCopyCwd: () => void;
  onSaveExtraDirs: (nextExtraDirs: string[]) => void; onOpenAvatarPicker: () => void; onResetAvatar: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const saveDisabled = props.busyTitle || !props.titleDraft.trim() || props.titleDraft.trim() === props.originalTitle.trim();
  return (
    <section className="mbot-gs-section" aria-label={t('chat:groupSettings.basicSection')}>
      <div className="mbot-gs-section__head"><span className="mbot-gs-section__title">{t('chat:groupSettings.basicSection')}</span></div>
      <GroupAvatarRow conversation={props.conversation} partners={props.partners} busyAvatar={props.busyAvatar} onOpenPicker={props.onOpenAvatarPicker} onResetAvatar={props.onResetAvatar} />
      <div className="mbot-gs-field">
        <label className="mbot-gs-field-label" htmlFor="mbot-gs-title-input">{t('chat:groupSettings.groupName')}</label>
        <div className="mbot-gs-title-row">
          <Input
            id="mbot-gs-title-input" size="sm" value={props.titleDraft} placeholder={t('chat:groupSettings.groupNamePlaceholder')}
            data-testid="group-settings-title-input" onChange={(e) => props.onTitleChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !saveDisabled) props.onSaveTitle(); }}
          />
          <Button variant="cta" size="sm" disabled={saveDisabled} loading={props.busyTitle} data-testid="group-settings-save-title" onClick={props.onSaveTitle}>{t('common:save')}</Button>
        </div>
      </div>
      <GroupWorkspaceDirsSection
        conversationId={props.conversation.id} cwd={props.cwd} extraDirs={props.extraDirs}
        copiedCwd={props.copiedCwd} busyExtraDirs={props.busyExtraDirs} onCopyCwd={props.onCopyCwd} onSaveExtraDirs={props.onSaveExtraDirs}
      />
    </section>
  );
}

function GroupReplyModeSection({ replyMode, busy, onChange }: {
  replyMode: GroupReplyMode;
  busy: boolean;
  onChange: (nextMode: GroupReplyMode) => void;
}) {
  const { t } = useTranslation('chat');
  const uiReplyMode: GroupUiReplyMode = replyMode === 'mentioned' ? 'mentioned' : 'lead';
  const replyOptions: readonly SegmentedOption<GroupUiReplyMode>[] = [
    { value: 'lead', label: t('groupSettings.replyModeLead'), disabled: busy },
    { value: 'mentioned', label: t('groupSettings.replyModeMentioned'), disabled: busy },
  ];
  const hint = uiReplyMode === 'lead' ? t('groupSettings.replyModeHintLead') : t('groupSettings.replyModeHintMentioned');
  return (
    <section className="mbot-gs-section" aria-label={t('groupSettings.replyModeSection')}>
      <div className="mbot-gs-section__head"><span className="mbot-gs-section__title">{t('groupSettings.replyModeSection')}</span></div>
      <div data-testid="group-settings-reply-mode">
        <SegmentedControl<GroupUiReplyMode>
          fullWidth size="sm" ariaLabel={t('groupSettings.replyModeSection')} value={uiReplyMode} options={replyOptions}
          onChange={(next) => { if (!busy && next !== uiReplyMode) onChange(next); }}
        />
      </div>
      <p className="mbot-gs-section__hint">{hint}</p>
    </section>
  );
}

function JoinedMemberRow({ member, partner, displayName, isLastMember, busy, onPromote, onRemove }: {
  member: ConversationMemberRecord; partner?: RegisteredPartnerRecord; displayName: string;
  isLastMember: boolean; busy: boolean; onPromote: (partnerId: string) => void; onRemove: (partnerId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const isLead = member.role === 'lead';
  const removeLabel = isLastMember ? t('groupSettings.minOneMember') : t('groupSettings.removeMemberAria', { name: displayName });
  return (
    <div className="mbot-gs-member-row" data-testid={`group-member-row-${member.partnerId}`}>
      <div className="mbot-gs-member-main">
        <EntityAvatar id={member.partnerId} name={displayName} avatar={partner?.avatar} avatarColor={partner?.avatarColor} size="sm" className={isLead ? 'mbot-gs-avatar--lead' : undefined} />
        <div className="mbot-gs-member-info">
          <div className="mbot-gs-member-name-row">
            <span className="mbot-gs-member-name" title={member.partnerId}>{displayName}</span>
            <Badge tone={isLead ? 'accent' : 'neutral'} size="xs">{isLead ? t('groupSettings.roleLead') : t('groupSettings.roleSpecialist')}</Badge>
          </div>
          <span className="mbot-gs-member-id">{member.harness}</span>
        </div>
      </div>
      <div className="mbot-gs-member-actions">
        {!isLead ? (
          <Button variant="secondary" size="xs" disabled={busy} data-testid={`promote-member-${member.partnerId}`} onClick={() => onPromote(member.partnerId)}>{t('groupSettings.setLead')}</Button>
        ) : null}
        <Button variant="ghost" size="xs" disabled={busy || isLastMember} title={removeLabel} aria-label={removeLabel} data-testid={`remove-member-${member.partnerId}`} onClick={() => onRemove(member.partnerId)}>
          <UserMinus size={12} aria-hidden="true" /><span>{t('groupSettings.removeBtn')}</span>
        </Button>
      </div>
    </div>
  );
}

function GroupMembersSection({ members, partners, busy, onPromote, onRemove, onAdd }: {
  members: readonly ConversationMemberRecord[];
  partners: readonly RegisteredPartnerRecord[];
  busy: boolean;
  onPromote: (partnerId: string) => void;
  onRemove: (partnerId: string) => void;
  onAdd: (partnerId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const memberIds = new Set(members.map((m) => m.partnerId));
  const addable = filterSelectablePartners(partners).filter((p) => !memberIds.has(p.partnerId));
  const isLastMember = members.length <= 1;
  return (
    <section className="mbot-gs-section" aria-label={t('groupSettings.membersSection')}>
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title">
          <Users size={14} aria-hidden="true" />
          <span>{t('groupSettings.membersSection')}</span>
          <Badge tone="neutral" size="xs">{t('groupSettings.membersCount', { count: members.length })}</Badge>
        </span>
        <GroupMemberPicker addable={addable} allPartners={partners} busy={busy} onAdd={onAdd} />
      </div>
      <div className="mbot-gs-list" data-testid="group-joined-members">
        {members.map((m) => (
          <JoinedMemberRow
            key={m.partnerId}
            member={m}
            partner={partners.find((p) => p.partnerId === m.partnerId)}
            displayName={getPartnerDisplayName(m.partnerId, partners)}
            isLastMember={isLastMember}
            busy={busy}
            onPromote={onPromote}
            onRemove={onRemove}
          />
        ))}
      </div>
      {isLastMember ? <p className="mbot-gs-section__hint">{t('groupSettings.minOneMemberHint')}</p> : null}
    </section>
  );
}

function GroupWorkflowOverviewSection({ definition, partners }: { definition: GroupWorkflowDefinition; partners: readonly RegisteredPartnerRecord[] }) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <section className="mbot-gs-section" aria-label={t('chat:groupSettings.workflowOverviewAria')} data-testid="group-settings-workflow-overview">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><GitBranch size={14} aria-hidden="true" /><span>{t('chat:groupSettings.workflowTitle')}</span></span>
        <Badge tone={definition.enabled ? 'ok' : 'neutral'} size="xs">{definition.enabled ? t('common:enabled') : t('common:disabled')}</Badge>
      </div>
      <div className="mbot-gs-wf-card">
        <div className="mbot-gs-wf-name">{definition.name}</div>
        {definition.description ? <p className="mbot-gs-wf-desc">{definition.description}</p> : null}
        <div className="mbot-gs-wf-stages" data-testid="group-settings-workflow-stages">
          {definition.stages.map((stage, idx) => (
            <span key={stage.id} className="mbot-gs-wf-step">
              <span className="mbot-gs-wf-stage" title={stage.description}>
                <span>{stage.label}</span>
                {stage.ownerPartnerId ? <span className="mbot-gs-wf-owner" title={stage.ownerPartnerId}>{getPartnerDisplayName(stage.ownerPartnerId, partners)}</span> : null}
              </span>
              {idx < definition.stages.length - 1 ? <span className="mbot-gs-wf-arrow" aria-hidden="true">→</span> : null}
            </span>
          ))}
        </div>
      </div>
      <p className="mbot-gs-section__hint">{t('chat:groupSettings.workflowHint')}</p>
    </section>
  );
}

function GroupBlackboardSection({ distillMode, busy, onChangeDistillMode, onOpenBlackboard }: {
  distillMode: ConversationDistillMode;
  busy: boolean;
  onChangeDistillMode: (nextMode: ConversationDistillMode) => void;
  onOpenBlackboard: () => void;
}) {
  const { t } = useTranslation('chat');
  const distillOptions: readonly SegmentedOption<ConversationDistillMode>[] = [
    { value: 'auto', label: t('groupSettings.distillAuto'), disabled: busy },
    { value: 'off', label: t('groupSettings.distillOff'), disabled: busy },
  ];
  return (
    <section className="mbot-gs-section" aria-label={t('groupSettings.blackboardSection')}>
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><Sparkles size={14} aria-hidden="true" /><span>{t('groupSettings.blackboardSection')}</span></span>
      </div>
      <div className="mbot-gs-companion-row">
        <div className="mbot-gs-companion-info">
          <span className="mbot-gs-companion-title">{t('groupSettings.distillSwitch')}</span>
          <span className="mbot-gs-companion-desc">{t('groupSettings.distillDesc')}</span>
        </div>
        <div data-testid="group-settings-distill-mode">
          <SegmentedControl<ConversationDistillMode>
            size="xs" ariaLabel={t('groupSettings.distillSwitch')} value={distillMode} options={distillOptions}
            onChange={(next) => { if (!busy && next !== distillMode) onChangeDistillMode(next); }}
          />
        </div>
      </div>
      <Button variant="secondary" size="sm" data-testid="group-settings-open-blackboard" onClick={onOpenBlackboard}>
        <Layers size={14} aria-hidden="true" /><span>{t('groupSettings.openBlackboardBtn')}</span>
      </Button>
    </section>
  );
}

function GroupNeedsAttentionRow({ conversation, busy, onToggle }: {
  conversation: ConversationRecord; busy: boolean; onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  const raw = conversation.meta?.notifications as { level?: string } | undefined;
  return (
    <section className="mbot-gs-section" aria-label={t('groupSettings.needsAttentionTitle')} data-testid="group-settings-needs-attention-row">
      <div className="mbot-gs-companion-row">
        <div className="mbot-gs-companion-info">
          <span className="mbot-gs-companion-title">{t('groupSettings.needsAttentionTitle')}</span>
          <span className="mbot-gs-companion-desc">{t('groupSettings.needsAttentionDesc')}</span>
        </div>
        <Switch checked={raw?.level === 'needs_attention'} disabled={busy} ariaLabel={t('groupSettings.needsAttentionTitle')} data-testid="group-settings-needs-attention-switch" onCheckedChange={onToggle} />
      </div>
    </section>
  );
}

function useGroupDrawerActions(conversation: ConversationRecord, open: boolean) {
  const [titleDraft, setTitleDraft] = useState(conversation.title);
  const [copiedCwd, setCopiedCwd] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  useEffect(() => { setTitleDraft(conversation.title); setCopiedCwd(false); }, [open, conversation.id, conversation.title, conversation.cwd]);
  const copyCwd = () => {
    if (!conversation.cwd) return;
    void copyTextToClipboard(conversation.cwd).then((ok) => {
      if (ok) { setCopiedCwd(true); showToast({ kind: 'success', title: i18n.t('chat:header.copiedCwd') }); }
    });
  };
  return {
    titleDraft, setTitleDraft, copiedCwd, busyKey, copyCwd, avatarPickerOpen, setAvatarPickerOpen,
    saveTitle: () => void runGroupMutation(setBusyKey, 'title', () => daemonStore.updateGroupSettings(conversation.id, { title: titleDraft.trim() }), i18n.t('chat:groupSettings.titleUpdated'), i18n.t('chat:groupSettings.titleUpdateFailed')),
    saveAvatar: (patch: { avatar: string | null; avatarColor: 'red' | 'orange' | 'amber' | 'green' | 'teal' | 'blue' | 'violet' | 'pink' | 'graphite' | null }) =>
      runGroupMutation(setBusyKey, 'avatar', () => daemonStore.updateGroupSettings(conversation.id, patch), patch.avatar ? i18n.t('chat:groupSettings.avatarUpdated') : i18n.t('chat:groupSettings.avatarReset'), i18n.t('chat:groupSettings.avatarUpdateFailed')),
    saveExtraDirs: (nextExtraDirs: string[]) => void runGroupMutation(setBusyKey, 'extraDirs', () => daemonStore.updateGroupSettings(conversation.id, { extraDirs: nextExtraDirs }), i18n.t('chat:groupSettings.extraDirsUpdated'), i18n.t('chat:groupSettings.extraDirsUpdateFailed')),
    setReplyMode: (replyMode: GroupReplyMode) => void runGroupMutation(setBusyKey, 'replyMode', () => daemonStore.updateGroupSettings(conversation.id, { replyMode }), i18n.t('chat:groupSettings.replyModeUpdated'), i18n.t('chat:groupSettings.replyModeUpdateFailed')),
    promoteMember: (partnerId: string) => void runGroupMutation(setBusyKey, `promote:${partnerId}`, () => daemonStore.setConversationMemberRole(conversation.id, partnerId, 'lead'), i18n.t('chat:groupSettings.promotedLead'), i18n.t('chat:groupSettings.promoteFailed')),
    removeMember: (partnerId: string) => void runGroupMutation(setBusyKey, `remove:${partnerId}`, () => daemonStore.removeConversationMember(conversation.id, partnerId), i18n.t('chat:groupSettings.removedMember'), i18n.t('chat:groupSettings.removeMemberFailed')),
    addMember: (partnerId: string) => void runGroupMutation(setBusyKey, `add:${partnerId}`, () => daemonStore.addConversationMember(conversation.id, partnerId), i18n.t('chat:groupSettings.addedMember'), i18n.t('chat:groupSettings.addMemberFailed')),
    setDistillMode: (mode: ConversationDistillMode) => void runGroupMutation(setBusyKey, 'distill', () => daemonStore.setConversationDistillMode(conversation.id, mode), mode === 'auto' ? i18n.t('chat:groupSettings.distillEnabled') : i18n.t('chat:groupSettings.distillDisabled'), i18n.t('chat:groupSettings.distillFailed')),
    setNeedsAttention: (next: boolean) => {
      const prev = (conversation.meta?.notifications as { outboundChannelIds?: readonly string[] } | undefined)?.outboundChannelIds ?? [];
      void runGroupMutation(setBusyKey, 'needsAttention', () => daemonStore.updateConversationMeta(conversation.id, { notifications: { level: next ? 'needs_attention' : 'all', outboundChannelIds: prev }, muted: false }), next ? i18n.t('chat:groupSettings.needsAttentionEnabled') : i18n.t('chat:groupSettings.needsAttentionDisabled'), i18n.t('chat:groupSettings.needsAttentionFailed'));
    },
  };
}

function GroupSettingsContent({ conversation, partners, workflowDefinition, distillMode, ctrl, onClose }: {
  conversation: ConversationRecord; partners: readonly RegisteredPartnerRecord[];
  workflowDefinition: GroupWorkflowDefinition | null; distillMode: ConversationDistillMode;
  ctrl: ReturnType<typeof useGroupDrawerActions>; onClose: () => void;
}) {
  return (
    <>
      <GroupBasicSection
        conversation={conversation} partners={partners} titleDraft={ctrl.titleDraft} originalTitle={conversation.title}
        cwd={conversation.cwd} extraDirs={extractGroupExtraDirs(conversation.meta)} copiedCwd={ctrl.copiedCwd}
        busyTitle={ctrl.busyKey === 'title'} busyExtraDirs={ctrl.busyKey === 'extraDirs'} busyAvatar={ctrl.busyKey === 'avatar'}
        onTitleChange={ctrl.setTitleDraft} onSaveTitle={ctrl.saveTitle} onCopyCwd={ctrl.copyCwd} onSaveExtraDirs={ctrl.saveExtraDirs}
        onOpenAvatarPicker={() => ctrl.setAvatarPickerOpen(true)} onResetAvatar={() => void ctrl.saveAvatar({ avatar: null, avatarColor: null })}
      />
      <GroupReplyModeSection replyMode={conversation.replyMode} busy={ctrl.busyKey === 'replyMode'} onChange={ctrl.setReplyMode} />
      <GroupMembersSection members={conversation.members} partners={partners} busy={ctrl.busyKey !== null} onPromote={ctrl.promoteMember} onRemove={ctrl.removeMember} onAdd={ctrl.addMember} />
      {workflowDefinition ? <GroupWorkflowOverviewSection definition={workflowDefinition} partners={partners} /> : null}
      <GroupBlackboardSection distillMode={distillMode} busy={ctrl.busyKey === 'distill'} onChangeDistillMode={ctrl.setDistillMode} onOpenBlackboard={() => { onClose(); openRightSidebarTab('blackboard'); }} />
      <FederationGroupSection conversationId={conversation.id} partners={partners} />
      <ConversationNotificationSection conversation={conversation} onNavigateToCallbacks={() => { onClose(); daemonStore.openSettings('callbacks'); }} />
      <GroupNeedsAttentionRow conversation={conversation} busy={ctrl.busyKey === 'needsAttention'} onToggle={ctrl.setNeedsAttention} />
      <GroupSettingsDangerZone conversation={conversation} busy={ctrl.busyKey !== null} onClose={onClose} />
      <AvatarPickerDialog
        open={ctrl.avatarPickerOpen} mode="group" entityId={conversation.id} entityName={conversation.title}
        currentAvatar={typeof conversation.meta?.avatar === 'string' ? conversation.meta.avatar : null}
        currentAvatarColor={typeof conversation.meta?.avatarColor === 'string' ? conversation.meta.avatarColor : null}
        groupPreviewConversation={conversation} partners={partners} onClose={() => ctrl.setAvatarPickerOpen(false)} onApply={(next) => ctrl.saveAvatar(next)}
      />
    </>
  );
}

export function GroupSettingsDrawer({ open, conversation, onClose, partners: partnersProp, docked = false }: GroupSettingsDrawerProps) {
  const { t } = useTranslation('chat');
  const storePartners = useDaemonStore((s) => s.partners);
  const workflowDefinition = useDaemonStore((s) => s.workflowByConv[conversation.id]?.definition ?? null);
  const partners = partnersProp ?? storePartners;
  const ctrl = useGroupDrawerActions(conversation, open);
  if (!open || conversation.kind !== 'group') return null;
  const distillMode: ConversationDistillMode =
    conversation.meta?.distillMode === 'off' || Boolean(conversation.meta?.distillModeManualOff) ? 'off' : 'auto';
  const replyModeText = conversation.replyMode === 'mentioned' ? t('groupSettings.replyModeMentioned') : t('groupSettings.replyModeLead');
  const subtitle = t('groupSettings.drawerSubtitle', { count: conversation.members.length, replyMode: replyModeText });
  const content = (
    <GroupSettingsContent conversation={conversation} partners={partners} workflowDefinition={workflowDefinition} distillMode={distillMode} ctrl={ctrl} onClose={onClose} />
  );
  if (docked) {
    return (
      <aside className="mbot-gs-docked" data-testid="group-settings-drawer" aria-label={t('groupSettings.drawerTitle')}>
        <div className="mbot-gs-docked__header">
          <div className="mbot-gs-docked__title-wrap">
            <h2 className="mbot-gs-docked__title">{t('groupSettings.drawerTitle')}</h2>
            <span className="mbot-gs-docked__subtitle">{subtitle}</span>
          </div>
          <Button variant="ghost" size="sm" iconOnly className="mbot-gs-docked__close" aria-label={t('groupSettings.drawerCloseAria')} onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </Button>
        </div>
        <div className="mbot-gs-docked__body"><div className="mbot-gs-shell">{content}</div></div>
      </aside>
    );
  }
  return (
    <div className="mbot-group-drawer-root">
      <Drawer open={open} onClose={onClose} title={t('groupSettings.drawerTitle')} subtitle={subtitle} width={440}>
        <div className="mbot-gs-shell" data-testid="group-settings-drawer">{content}</div>
      </Drawer>
    </div>
  );
}
