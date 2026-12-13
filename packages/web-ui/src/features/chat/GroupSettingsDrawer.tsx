/**
 * Purpose: Responsive slide-over GroupSettingsDrawer for group title, replyMode, members/lead roles, read-only workflow overview, distill mode, and blackboard shortcut.
 * Context: Opened from ConversationHeaderBar only when conversation.kind === 'group'; strictly contains zero workflow config forms.
 * Exports/Usage: Export GroupSettingsDrawer and GroupSettingsDrawerProps from './GroupSettingsDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/workspaceHubStore.ts.
 */
import { useEffect, useState } from 'react';
import { GitBranch, Layers, Sparkles, UserMinus, Users, X } from 'lucide-react';
import { Badge, Button, Drawer, Input, SegmentedControl, Switch, showToast, type SegmentedOption } from '../../components/ui/index.ts';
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

const REPLY_OPTIONS: readonly SegmentedOption<GroupUiReplyMode>[] = [
  { value: 'lead', label: '未指定时负责人接话' },
  { value: 'mentioned', label: '仅 @ 点名回复' },
];

const DISTILL_OPTIONS: readonly SegmentedOption<ConversationDistillMode>[] = [
  { value: 'auto', label: '自动蒸馏' },
  { value: 'off', label: '关闭' },
];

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
  const hasCustomAvatar = Boolean(typeof props.conversation.meta?.avatar === 'string' && props.conversation.meta.avatar.trim());
  return (
    <div className="mbot-avatar-field-row">
      <GroupAvatar conversation={props.conversation} partners={props.partners} size="lg" />
      <div className="mbot-avatar-field-row__meta">
        <span className="mbot-avatar-field-row__title">群头像</span>
        <span className="mbot-avatar-field-row__hint">{hasCustomAvatar ? '已设置自定义群头像' : '默认展示成员组合头像'}</span>
      </div>
      <div className="mbot-avatar-field-row__actions">
        {hasCustomAvatar ? (
          <Button variant="ghost" size="xs" disabled={props.busyAvatar} data-testid="group-settings-reset-avatar" onClick={props.onResetAvatar}>恢复成员组合头像</Button>
        ) : null}
        <Button variant="secondary" size="xs" disabled={props.busyAvatar} data-testid="group-settings-change-avatar" onClick={props.onOpenPicker}>更换群头像</Button>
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
  const saveDisabled = props.busyTitle || !props.titleDraft.trim() || props.titleDraft.trim() === props.originalTitle.trim();
  return (
    <section className="mbot-gs-section" aria-label="基本信息">
      <div className="mbot-gs-section__head"><span className="mbot-gs-section__title">基本信息</span></div>
      <GroupAvatarRow conversation={props.conversation} partners={props.partners} busyAvatar={props.busyAvatar} onOpenPicker={props.onOpenAvatarPicker} onResetAvatar={props.onResetAvatar} />
      <div className="mbot-gs-field">
        <label className="mbot-gs-field-label" htmlFor="mbot-gs-title-input">群名称</label>
        <div className="mbot-gs-title-row">
          <Input
            id="mbot-gs-title-input" size="sm" value={props.titleDraft} placeholder="输入群聊名称"
            data-testid="group-settings-title-input" onChange={(e) => props.onTitleChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !saveDisabled) props.onSaveTitle(); }}
          />
          <Button variant="cta" size="sm" disabled={saveDisabled} loading={props.busyTitle} data-testid="group-settings-save-title" onClick={props.onSaveTitle}>保存</Button>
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
  const uiReplyMode: GroupUiReplyMode = replyMode === 'mentioned' ? 'mentioned' : 'lead';
  const hint = uiReplyMode === 'lead'
    ? '未通过 @ 指定伙伴时，自动由群聊负责人接话；显式 @ 伙伴时仅唤醒被点名成员。'
    : '仅在消息中通过 @伙伴 显式点名时才唤醒对应成员回复，未点名时全员静默。';
  return (
    <section className="mbot-gs-section" aria-label="唤醒策略">
      <div className="mbot-gs-section__head"><span className="mbot-gs-section__title">唤醒策略</span></div>
      <div data-testid="group-settings-reply-mode">
        <SegmentedControl<GroupUiReplyMode>
          fullWidth
          size="sm"
          ariaLabel="唤醒策略"
          value={uiReplyMode}
          options={REPLY_OPTIONS.map((opt) => ({ ...opt, disabled: busy }))}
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
  const isLead = member.role === 'lead';
  const removeLabel = isLastMember ? '至少保留 1 名成员' : `移除成员 ${displayName}`;
  return (
    <div className="mbot-gs-member-row" data-testid={`group-member-row-${member.partnerId}`}>
      <div className="mbot-gs-member-main">
        <EntityAvatar id={member.partnerId} name={displayName} avatar={partner?.avatar} avatarColor={partner?.avatarColor} size="sm" className={isLead ? 'mbot-gs-avatar--lead' : undefined} />
        <div className="mbot-gs-member-info">
          <div className="mbot-gs-member-name-row">
            <span className="mbot-gs-member-name">{displayName}</span>
            <Badge tone={isLead ? 'accent' : 'neutral'} size="xs">{isLead ? '负责人 Lead' : '专家 Specialist'}</Badge>
          </div>
          <span className="mbot-gs-member-id">@{member.partnerId} · {member.harness}</span>
        </div>
      </div>
      <div className="mbot-gs-member-actions">
        {!isLead ? (
          <Button variant="secondary" size="xs" disabled={busy} data-testid={`promote-member-${member.partnerId}`} onClick={() => onPromote(member.partnerId)}>设为负责人</Button>
        ) : null}
        <Button variant="ghost" size="xs" disabled={busy || isLastMember} title={removeLabel} aria-label={removeLabel} data-testid={`remove-member-${member.partnerId}`} onClick={() => onRemove(member.partnerId)}>
          <UserMinus size={12} aria-hidden="true" /><span>移除</span>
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
  const memberIds = new Set(members.map((m) => m.partnerId));
  const addable = filterSelectablePartners(partners).filter((p) => !memberIds.has(p.partnerId));
  const isLastMember = members.length <= 1;
  return (
    <section className="mbot-gs-section" aria-label="群成员管理">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title">
          <Users size={14} aria-hidden="true" />
          <span>群成员管理</span>
          <Badge tone="neutral" size="xs">{members.length} 人</Badge>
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
      {isLastMember ? <p className="mbot-gs-section__hint">至少保留 1 名成员，无法移除最后一人。</p> : null}
    </section>
  );
}

function GroupWorkflowOverviewSection({ definition }: { definition: GroupWorkflowDefinition }) {
  return (
    <section className="mbot-gs-section" aria-label="群组 Workflow 概览" data-testid="group-settings-workflow-overview">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><GitBranch size={14} aria-hidden="true" /><span>群组 Workflow</span></span>
        <Badge tone={definition.enabled ? 'ok' : 'neutral'} size="xs">{definition.enabled ? '已启用' : '未启用'}</Badge>
      </div>
      <div className="mbot-gs-wf-card">
        <div className="mbot-gs-wf-name">{definition.name}</div>
        {definition.description ? <p className="mbot-gs-wf-desc">{definition.description}</p> : null}
        <div className="mbot-gs-wf-stages" data-testid="group-settings-workflow-stages">
          {definition.stages.map((stage, idx) => (
            <span key={stage.id} className="mbot-gs-wf-step">
              <span className="mbot-gs-wf-stage" title={stage.description}>
                <span>{stage.label}</span>
                {stage.ownerPartnerId ? <span className="mbot-gs-wf-owner">@{stage.ownerPartnerId}</span> : null}
              </span>
              {idx < definition.stages.length - 1 ? <span className="mbot-gs-wf-arrow" aria-hidden="true">→</span> : null}
            </span>
          ))}
        </div>
      </div>
      <p className="mbot-gs-section__hint">由 MBot 维护，在对话中直接交代修改</p>
    </section>
  );
}

function GroupBlackboardSection({ distillMode, busy, onChangeDistillMode, onOpenBlackboard }: {
  distillMode: ConversationDistillMode;
  busy: boolean;
  onChangeDistillMode: (nextMode: ConversationDistillMode) => void;
  onOpenBlackboard: () => void;
}) {
  return (
    <section className="mbot-gs-section" aria-label="伴生黑板与蒸馏">
      <div className="mbot-gs-section__head">
        <span className="mbot-gs-section__title"><Sparkles size={14} aria-hidden="true" /><span>伴生黑板与蒸馏</span></span>
      </div>
      <div className="mbot-gs-companion-row">
        <div className="mbot-gs-companion-info">
          <span className="mbot-gs-companion-title">伴生蒸馏开关</span>
          <span className="mbot-gs-companion-desc">自动提炼关键事实与结论沉淀至群内黑板</span>
        </div>
        <div data-testid="group-settings-distill-mode">
          <SegmentedControl<ConversationDistillMode>
            size="xs"
            ariaLabel="伴生蒸馏开关"
            value={distillMode}
            options={DISTILL_OPTIONS.map((opt) => ({ ...opt, disabled: busy }))}
            onChange={(next) => { if (!busy && next !== distillMode) onChangeDistillMode(next); }}
          />
        </div>
      </div>
      <Button variant="secondary" size="sm" data-testid="group-settings-open-blackboard" onClick={onOpenBlackboard}>
        <Layers size={14} aria-hidden="true" /><span>打开群内黑板与事宜</span>
      </Button>
    </section>
  );
}

function GroupNeedsAttentionRow({ conversation, busy, onToggle }: {
  conversation: ConversationRecord; busy: boolean; onToggle: (next: boolean) => void;
}) {
  const raw = conversation.meta?.notifications as { level?: string } | undefined;
  return (
    <section className="mbot-gs-section" aria-label="仅需介入时提醒" data-testid="group-settings-needs-attention-row">
      <div className="mbot-gs-companion-row">
        <div className="mbot-gs-companion-info">
          <span className="mbot-gs-companion-title">仅需介入时提醒</span>
          <span className="mbot-gs-companion-desc">仅需介入时提醒（跳过常规完成，仅在审批/提问/异常时推送）</span>
        </div>
        <Switch checked={raw?.level === 'needs_attention'} disabled={busy} ariaLabel="仅需介入时提醒" data-testid="group-settings-needs-attention-switch" onCheckedChange={onToggle} />
      </div>
    </section>
  );
}

function GroupGuestInviteFutureRow() {
  return (
    <section className="mbot-gs-section" aria-label="外部访客邀请" data-testid="group-settings-guest-invite-shell">
      <div className="mbot-gs-companion-row">
        <div className="mbot-gs-companion-info">
          <span className="mbot-gs-companion-title">外部访客邀请</span>
          <span className="mbot-gs-companion-desc">Phase 3 · 生成单群限权邀请链接，邀请外部协作者加入当前群聊</span>
        </div>
        <Badge tone="neutral" size="xs">即将支持</Badge>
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
      if (ok) { setCopiedCwd(true); showToast({ kind: 'success', title: '已复制工作目录' }); }
    });
  };
  return {
    titleDraft, setTitleDraft, copiedCwd, busyKey, copyCwd, avatarPickerOpen, setAvatarPickerOpen,
    saveTitle: () => void runGroupMutation(setBusyKey, 'title', () => daemonStore.updateGroupSettings(conversation.id, { title: titleDraft.trim() }), '群聊名称已更新', '更新群聊名称失败'),
    saveAvatar: (patch: { avatar: string | null; avatarColor: 'red' | 'orange' | 'amber' | 'green' | 'teal' | 'blue' | 'violet' | 'pink' | 'graphite' | null }) =>
      runGroupMutation(setBusyKey, 'avatar', () => daemonStore.updateGroupSettings(conversation.id, patch), patch.avatar ? '群头像已更新' : '已恢复成员组合头像', '更新群头像失败'),
    saveExtraDirs: (nextExtraDirs: string[]) => void runGroupMutation(setBusyKey, 'extraDirs', () => daemonStore.updateGroupSettings(conversation.id, { extraDirs: nextExtraDirs }), '关联项目目录已更新', '更新关联项目目录失败'),
    setReplyMode: (replyMode: GroupReplyMode) => void runGroupMutation(setBusyKey, 'replyMode', () => daemonStore.updateGroupSettings(conversation.id, { replyMode }), '唤醒策略已更新', '切换唤醒策略失败'),
    promoteMember: (partnerId: string) => void runGroupMutation(setBusyKey, `promote:${partnerId}`, () => daemonStore.setConversationMemberRole(conversation.id, partnerId, 'lead'), '已设为群聊负责人', '设置负责人失败'),
    removeMember: (partnerId: string) => void runGroupMutation(setBusyKey, `remove:${partnerId}`, () => daemonStore.removeConversationMember(conversation.id, partnerId), '已移除群成员', '移除成员失败'),
    addMember: (partnerId: string) => void runGroupMutation(setBusyKey, `add:${partnerId}`, () => daemonStore.addConversationMember(conversation.id, partnerId), '已邀请加入群聊', '添加成员失败'),
    setDistillMode: (mode: ConversationDistillMode) => void runGroupMutation(setBusyKey, 'distill', () => daemonStore.setConversationDistillMode(conversation.id, mode), mode === 'auto' ? '已开启自动蒸馏' : '已关闭伴生蒸馏', '切换蒸馏模式失败'),
    setNeedsAttention: (next: boolean) => {
      const prev = (conversation.meta?.notifications as { outboundChannelIds?: readonly string[] } | undefined)?.outboundChannelIds ?? [];
      void runGroupMutation(setBusyKey, 'needsAttention', () => daemonStore.updateConversationMeta(conversation.id, { notifications: { level: next ? 'needs_attention' : 'all', outboundChannelIds: prev }, muted: false }), next ? '已开启仅需介入时提醒' : '已恢复全部消息提醒', '更新消息提醒模式失败');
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
      {workflowDefinition ? <GroupWorkflowOverviewSection definition={workflowDefinition} /> : null}
      <GroupBlackboardSection distillMode={distillMode} busy={ctrl.busyKey === 'distill'} onChangeDistillMode={ctrl.setDistillMode} onOpenBlackboard={() => { onClose(); openRightSidebarTab('blackboard'); }} />
      <GroupGuestInviteFutureRow />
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
  const storePartners = useDaemonStore((s) => s.partners);
  const workflowDefinition = useDaemonStore((s) => s.workflowByConv[conversation.id]?.definition ?? null);
  const partners = partnersProp ?? storePartners;
  const ctrl = useGroupDrawerActions(conversation, open);
  if (!open || conversation.kind !== 'group') return null;
  const distillMode: ConversationDistillMode =
    conversation.meta?.distillMode === 'off' || Boolean(conversation.meta?.distillModeManualOff) ? 'off' : 'auto';
  const subtitle = `${conversation.members.length} 位成员 · ${conversation.replyMode === 'mentioned' ? '仅 @ 点名回复' : '未指定时负责人接话'}`;
  const content = (
    <GroupSettingsContent conversation={conversation} partners={partners} workflowDefinition={workflowDefinition} distillMode={distillMode} ctrl={ctrl} onClose={onClose} />
  );
  if (docked) {
    return (
      <aside className="mbot-gs-docked" data-testid="group-settings-drawer" aria-label="群聊设置">
        <div className="mbot-gs-docked__header">
          <div className="mbot-gs-docked__title-wrap">
            <h2 className="mbot-gs-docked__title">群聊设置</h2>
            <span className="mbot-gs-docked__subtitle">{subtitle}</span>
          </div>
          <Button variant="ghost" size="sm" iconOnly className="mbot-gs-docked__close" aria-label="关闭群聊设置" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </Button>
        </div>
        <div className="mbot-gs-docked__body"><div className="mbot-gs-shell">{content}</div></div>
      </aside>
    );
  }
  return (
    <div className="mbot-group-drawer-root">
      <Drawer open={open} onClose={onClose} title="群聊设置" subtitle={subtitle} width={440}>
        <div className="mbot-gs-shell" data-testid="group-settings-drawer">{content}</div>
      </Drawer>
    </div>
  );
}
