/**
 * Purpose: Header badges, chips, and popover helpers for ConversationHeaderBar.
 * Context: Keeps ConversationHeaderBar.tsx <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export usePopoverDismiss, CwdCopyChip, ConversationHeaderAvatar, ConversationHeaderProjectBadge, MemberAvatarChips, BrokerHealthPill, GroupPartnerAddMentionButton, ConversationBlackboardTrigger.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { AtSign, Check, Download, FolderOpen, GitBranch, Layers, UserPlus } from 'lucide-react';
import { Tooltip } from '../../components/ui/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  resolveBrokerHealth,
  toScopeKey,
  type ChatMessageRecord,
  type ConnectionStatus,
  type ConversationRecord,
  type DaemonHealthSnapshot,
  type RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  buildConversationExportFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from './conversationExport.ts';
import { EntityAvatar, GroupAvatar } from '../avatar/index.ts';
import {
  ProjectAvatar,
  projectStore,
  resolveConversationOwningProject,
  resolveEffectiveProjectIcon,
  useProjectStore,
} from '../projects/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { isSidebarGroupChat } from '../sidebar/sidebarGroupChats.ts';

const EMPTY_MESSAGES: readonly ChatMessageRecord[] = [];

function compactCwdLabel(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  return parts.length <= 2 ? cleaned : `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function usePopoverDismiss(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    const onPointer = (ev: MouseEvent) => {
      if (ref.current && !ref.current.contains(ev.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onPointer);
    };
  }, [open, ref, onClose]);
}

export function CwdCopyChip({ cwd }: { cwd: string }) {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  const shortCwd = compactCwdLabel(cwd);

  const handleCopy = () => {
    void copyTextToClipboard(cwd).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <Tooltip content={copied ? t('header.copiedPath', { cwd }) : t('header.copyCwdTip', { cwd })} side="bottom">
      <button
        type="button"
        className={`mbot-header-chip mbot-header-chip--cwd ${copied ? 'mbot-header-chip--copied' : ''}`}
        onClick={handleCopy}
        aria-label={t('header.copyCwdAria', { cwd })}
      >
        {copied ? <Check size={11} aria-hidden="true" /> : <FolderOpen size={11} aria-hidden="true" />}
        <span className="mbot-header-chip__cwd-text">{copied ? `✓ ${shortCwd}` : shortCwd}</span>
      </button>
    </Tooltip>
  );
}

export function ConversationHeaderAvatar({ conversation }: { readonly conversation: ConversationRecord }) {
  const partners = useDaemonStore((s) => s.partners);
  if (isSidebarGroupChat(conversation)) {
    return <GroupAvatar conversation={conversation} partners={partners} size="xs" />;
  }
  const leadMember = conversation.members.find((m) => m.role === 'lead') ?? conversation.members[0];
  const dmPartnerId = conversation.dedicatedPartnerId?.trim() || leadMember?.partnerId;
  if (!dmPartnerId) return null;
  const partner = partners.find((p) => p.partnerId === dmPartnerId);
  const displayName = getPartnerDisplayName(dmPartnerId, partners);
  return <EntityAvatar id={dmPartnerId} name={displayName} avatar={partner?.avatar} avatarColor={partner?.avatarColor} size="xs" />;
}

export interface ConversationHeaderProjectBadgeProps {
  readonly conversation: ConversationRecord;
  readonly labelOverride?: string;
  readonly titleOverride?: string;
  readonly className?: string;
}

function shouldHideHeaderProjectBadge(conversation: ConversationRecord): boolean {
  if (isSidebarGroupChat(conversation)) return true;
  if (Boolean(conversation.dedicatedPartnerId?.trim())) return true;
  const rawSourceGroup = conversation.meta?.sourceGroupId;
  return typeof rawSourceGroup === 'string' && rawSourceGroup.trim().length > 0;
}

export function ConversationHeaderProjectBadge({
  conversation,
  labelOverride,
  titleOverride,
  className,
}: ConversationHeaderProjectBadgeProps) {
  const { t } = useTranslation('chat');
  const projects = useProjectStore((s) => s.projects);
  if (shouldHideHeaderProjectBadge(conversation)) return null;
  const ownership = resolveConversationOwningProject(conversation, projects);
  if (!ownership) return null;

  const { project, isChildWorktree, worktreeBranch, worktreeName } = ownership;
  const displayLabel = labelOverride?.trim() || project.name;
  const branchText = isChildWorktree ? (worktreeBranch || worktreeName || 'worktree') : null;
  const defaultTitle = branchText
    ? t('header.projectWorktreeTitle', { name: project.name, branch: branchText })
    : t('header.projectTitle', { name: project.name });
  const titleText = titleOverride ?? defaultTitle;
  const badgeClass = className ? `mbot-header-project-badge ${className}` : 'mbot-header-project-badge';

  return (
    <button
      type="button"
      className={badgeClass}
      data-tauri-drag-region="false"
      data-testid="header-project-badge"
      title={titleText}
      aria-label={titleText}
      onClick={() => projectStore.openEditModal(project)}
    >
      <ProjectAvatar icon={resolveEffectiveProjectIcon(project)} name={project.name} seed={project.rootPath} size="xs" />
      <span className="mbot-header-project-badge__name">{displayLabel}</span>
      {branchText ? (
        <span className="mbot-header-project-badge__branch" data-testid="header-worktree-branch-pill">
          <GitBranch size={11} aria-hidden="true" />
          <span className="mbot-header-project-badge__branch-text">{branchText}</span>
        </span>
      ) : null}
    </button>
  );
}

export function MemberAvatarChips({
  conversation,
  partners,
}: {
  conversation: ConversationRecord;
  partners: readonly RegisteredPartnerRecord[];
}) {
  const { t } = useTranslation('chat');
  if (conversation.members.length === 0) return null;

  const visible = conversation.members.slice(0, 3);
  const extraCount = conversation.members.length - visible.length;
  const fullRoster = conversation.members
    .map((m) => `${getPartnerDisplayName(m.partnerId, partners)} (${m.harness})`)
    .join(' · ');

  return (
    <Tooltip content={fullRoster} side="bottom">
      <div className="mbot-header-members" aria-label={t('header.membersAria')}>
        {visible.map((m) => {
          const name = getPartnerDisplayName(m.partnerId, partners);
          const partner = partners.find((p) => p.partnerId === m.partnerId);
          return (
            <span key={m.partnerId} className="mbot-header-member-chip">
              <EntityAvatar id={m.partnerId} name={name} avatar={partner?.avatar} avatarColor={partner?.avatarColor} size="xs" className="mbot-header-member-avatar" />
              <span className="mbot-header-member-name">{name}</span>
            </span>
          );
        })}
        {extraCount > 0 ? <span className="mbot-header-member-more">+{extraCount}</span> : null}
      </div>
    </Tooltip>
  );
}

export function BrokerHealthPill({
  health,
  connectionStatus,
}: {
  health: DaemonHealthSnapshot | null;
  connectionStatus: ConnectionStatus;
}) {
  const broker = resolveBrokerHealth(health);
  const isOffline = connectionStatus === 'offline' || (!broker.healthy && broker.status === 'offline');
  const isDegraded = !isOffline && (broker.status === 'degraded' || connectionStatus === 'reconnecting');
  if (!isOffline && !isDegraded) return null;
  const dotClass = isOffline ? 'mbot-broker-dot--offline' : 'mbot-broker-dot--degraded';
  const shortText = isOffline ? 'Broker · Offline' : 'Broker · Degraded';
  const tipParts = [broker.label, broker.url, broker.connectedPeers > 0 ? `${broker.connectedPeers} peers` : null].filter(Boolean);

  return (
    <Tooltip content={tipParts.join(' · ')} side="bottom">
      <span className="mbot-header-pill mbot-header-pill--broker" role="status">
        <span className={`mbot-broker-dot ${dotClass}`} aria-hidden="true" />
        <span>{shortText}</span>
      </span>
    </Tooltip>
  );
}

function GroupPartnerMentionMenu({
  conversationId,
  partners,
  memberIds,
  onMention,
}: {
  conversationId: string;
  partners: readonly RegisteredPartnerRecord[];
  memberIds: ReadonlySet<string>;
  onMention: (partnerId: string) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-header-more-menu" role="menu" aria-label={t('header.groupPartnersMenuAria')} style={{ minWidth: 220 }}>
      {partners.map((p) => {
        const joined = memberIds.has(p.partnerId);
        const displayName = getPartnerDisplayName(p.partnerId, partners);
        return (
          <div key={p.partnerId} className="mbot-header-more-menu__item" style={{ justifyContent: 'space-between', cursor: 'default' }}>
            <span>{displayName}</span>
            <span style={{ display: 'inline-flex', gap: 4 }}>
              {!joined ? (
                <button type="button" className="mbot-header-pill" onClick={() => void daemonStore.addConversationMember(conversationId, p.partnerId)}>
                  {t('header.join')}
                </button>
              ) : null}
              <button type="button" className="mbot-header-pill" onClick={() => onMention(p.partnerId)} aria-label={t('header.mentionAria', { name: displayName })}>
                <AtSign size={10} />
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function GroupPartnerAddMentionButton({
  conversation,
  partners,
}: {
  conversation: ConversationRecord;
  partners: readonly RegisteredPartnerRecord[];
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(open, wrapRef, () => setOpen(false));
  const memberIds = new Set(conversation.members.map((m) => m.partnerId));

  const handleMention = (partnerId: string) => {
    const scopeKey = toScopeKey(conversation.id, null);
    const current = daemonStore.getState().draftsByScope[scopeKey] ?? '';
    const token = `@${partnerId} `;
    daemonStore.setDraft(conversation.id, null, current.includes(`@${partnerId}`) ? current : `${current}${current && !current.endsWith(' ') ? ' ' : ''}${token}`);
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="mbot-threads-toggle-wrap">
      <Tooltip content={t('header.addOrMentionTip')} side="bottom">
        <button type="button" className="mbot-header-pill" aria-label={t('header.addOrMentionAria')} onClick={() => setOpen((v) => !v)}>
          <UserPlus size={11} aria-hidden="true" />
          <span>{t('header.membersBtn')}</span>
        </button>
      </Tooltip>
      {open ? <GroupPartnerMentionMenu conversationId={conversation.id} partners={partners} memberIds={memberIds} onMention={handleMention} /> : null}
    </div>
  );
}

export function ConversationExportButton({ conversationId }: { conversationId?: string }) {
  const { t } = useTranslation('chat');
  const [exported, setExported] = useState(false);
  const activeConversationId = useDaemonStore((s) => conversationId ?? s.activeConversationId);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const conversation = useDaemonStore((s) =>
    activeConversationId ? s.conversations.find((c) => c.id === activeConversationId) : undefined,
  );
  const partners = useDaemonStore((s) => s.partners);
  const messages = useDaemonStore((s) =>
    activeConversationId ? (s.messagesByScope[toScopeKey(activeConversationId, activeThreadId)] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );

  if (!conversation) return null;

  const handleExport = () => {
    const md = formatConversationMarkdown({ conversation, messages, partners });
    downloadMarkdownFile(buildConversationExportFilename(conversation.title, conversation.id), md);
    void copyMarkdownToClipboard(md);
    setExported(true);
    window.setTimeout(() => setExported(false), 1500);
  };

  return (
    <Tooltip content={exported ? t('header.exportedTip') : t('header.exportTip')} side="bottom">
      <button
        type="button"
        className={`mbot-header-pill${exported ? ' mbot-header-chip--copied' : ''}`}
        aria-label={t('header.exportAria')}
        data-testid="conversation-export-button"
        onClick={handleExport}
      >
        {exported ? <Check size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
        <span>{exported ? t('header.exported') : t('header.exportBtn')}</span>
      </button>
    </Tooltip>
  );
}

export function ConversationBlackboardTrigger({
  activeSuCount,
  activeEntries,
  highWatermark,
  open,
  onOpen,
}: {
  activeSuCount: number;
  activeEntries: number;
  highWatermark: number;
  open: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      <Tooltip content={t('header.blackboardTip', { suCount: activeSuCount, active: activeEntries, high: highWatermark })} side="bottom">
        <button
          type="button"
          className={`mbot-header-pill${open ? ' mbot-header-pill--active' : ''}`}
          aria-label={t('header.blackboardAria')}
          data-testid="blackboard-trigger"
          onClick={onOpen}
        >
          <Layers size={12} aria-hidden="true" />
          <span>{t('header.blackboardPill', { suCount: activeSuCount, active: activeEntries, high: highWatermark })}</span>
        </button>
      </Tooltip>
      <ConversationExportButton />
    </>
  );
}
