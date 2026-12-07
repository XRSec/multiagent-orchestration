/**
 * Purpose: User, partner, and system chat message row with frameless historical trajectory parity and hover actions.
 * Context: Renders inside ScopeMessageStream; shares one partner avatar across trajectory and final prose per Cindy chat-surfaces.md.
 * Exports/Usage: Import MessageBubble and MessageBubbleProps from './MessageBubble.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../types/index.ts, ./MarkdownContent.tsx, ./MessageTrajectory.tsx.
 */
import { useEffect, useState } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Copy, GitBranch, MessageSquarePlus, MessagesSquare, Pencil, Quote, RotateCcw, X,
} from 'lucide-react';
import { Badge, showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  extractHistoricalTrajectory,
  IMAGE_ATTACHMENT_MIME_TYPES,
  type ChatMessageRecord,
  type HistoricalTrajectoryData,
  type ImageAttachment,
  type ImageAttachmentMimeType,
  type MessageTrajectoryRef,
  type TopicThreadRecord,
} from '../../types/index.ts';
import { InlineUserMessageEditor } from './InlineUserMessageEditor.tsx';
import { MarkdownContent } from './MarkdownContent.tsx';
import { formatProcessSummaryLine, HistoricalTrajectoryBlock, ProcessSummaryBar } from './MessageTrajectory.tsx';
import { executeForkConversationAction, RewindConfirmDialog } from './RewindConfirmDialog.tsx';
import { getPartnerAvatarStyle, getPartnerInitials } from './TrajectoryTree.tsx';
import { isSuppressedPartnerMessage, summarizeStepGroup } from './trajectoryModel.ts';
import './chat.css';

export interface MessageBubbleProps {
  message: ChatMessageRecord;
  conversationId: string;
  threadId: string | null;
  senderLabel: string;
  linkedThread?: TopicThreadRecord;
  linkedThreadReplyCount?: number;
  compact?: boolean;
  isDedicatedPartnerChat?: boolean;
  onInspectProcess?: (message: ChatMessageRecord) => void;
}

function formatMessageTime(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
}

function buildFallbackText(message: ChatMessageRecord, trajectory: HistoricalTrajectoryData | null): string {
  if (message.content.trim().length > 0) return message.content;
  if (!trajectory) return '';
  return trajectory.toolCalls.length > 0 ? summarizeStepGroup(trajectory.toolCalls) : trajectory.thinking.trim();
}

function buildExcerpt(raw: string, maxLen = 96): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '历史执行轨迹';
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function deriveThreadTitle(raw: string): string {
  const firstLine = (raw.trim().split('\n')[0] ?? '').replace(/^[#>*`\s]+/, '').trim();
  if (!firstLine) return '新话题';
  return firstLine.length <= 40 ? firstLine : `${firstLine.slice(0, 39)}…`;
}

function triggerReplyQuote(
  message: ChatMessageRecord,
  copySource: string,
  conversationId: string,
  threadId: string | null,
): void {
  daemonStore.setReplyTarget(conversationId, threadId, {
    messageId: message.id,
    senderKind: message.senderKind,
    senderId: message.senderId,
    excerpt: buildExcerpt(copySource),
  });
}

function triggerOpenThread(messageId: string, copySource: string, conversationId: string): void {
  void daemonStore.startOrOpenThread({
    conversationId,
    threadRootId: messageId,
    title: deriveThreadTitle(copySource),
  });
}

function MessageForkButton({
  conversationId,
  threadId,
  messageId,
}: {
  conversationId: string;
  threadId: string | null;
  messageId: string;
}) {
  const [forking, setForking] = useState(false);
  const handleFork = async () => {
    if (forking) return;
    setForking(true);
    try {
      await executeForkConversationAction(
        { forkConversation: daemonStore.forkConversation, notifyToast: showToast },
        { conversationId, targetMessageId: messageId, threadId },
      );
    } finally {
      setForking(false);
    }
  };
  return (
    <button type="button" className="mbot-msg-action-btn" disabled={forking} data-testid="msg-action-fork" onClick={() => void handleFork()}>
      <GitBranch size={12} aria-hidden="true" />
      <span>{forking ? '分叉中...' : '分叉'}</span>
    </button>
  );
}

interface MessageActionBarProps {
  message: ChatMessageRecord;
  copySource: string;
  conversationId: string;
  threadId: string | null;
  hasThread: boolean;
  onStartEdit: () => void;
  onOpenRewind: () => void;
}

function MessageActionBar({
  message, copySource, conversationId, threadId, hasThread, onStartEdit, onOpenRewind,
}: MessageActionBarProps) {
  const [copied, setCopied] = useState(false);
  const isUser = message.senderKind === 'user';
  const canFork = isUser || message.senderKind === 'partner';
  const handleCopy = () => {
    if (!copySource) return;
    void copyTextToClipboard(copySource).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="mbot-msg-actions" role="toolbar" aria-label="消息操作">
      {threadId === null ? (
        <button type="button" className="mbot-msg-action-btn" onClick={() => triggerOpenThread(message.id, copySource, conversationId)}>
          <MessageSquarePlus size={12} aria-hidden="true" /><span>{hasThread ? '查看话题' : '开启话题'}</span>
        </button>
      ) : null}
      <button type="button" className="mbot-msg-action-btn" onClick={() => triggerReplyQuote(message, copySource, conversationId, threadId)}>
        <Quote size={12} aria-hidden="true" /><span>引用</span>
      </button>
      {copySource ? (
        <button type="button" className="mbot-msg-action-btn" onClick={handleCopy}>
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}<span>{copied ? '已复制' : '复制'}</span>
        </button>
      ) : null}
      {isUser ? (
        <>
          <button type="button" className="mbot-msg-action-btn" data-testid="msg-action-edit" onClick={onStartEdit}>
            <Pencil size={12} aria-hidden="true" /><span>编辑</span>
          </button>
          <button type="button" className="mbot-msg-action-btn" data-testid="msg-action-rewind" onClick={onOpenRewind}>
            <RotateCcw size={12} aria-hidden="true" /><span>回退</span>
          </button>
        </>
      ) : null}
      {canFork ? <MessageForkButton conversationId={conversationId} threadId={threadId} messageId={message.id} /> : null}
    </div>
  );
}

function MessageHeaderRow({
  isUser, senderLabel, senderId, agentSlug, timeLabel,
}: {
  isUser: boolean; senderLabel: string; senderId: string; agentSlug?: string | null; timeLabel: string;
}) {
  const rawBadgeText = agentSlug && agentSlug !== senderId ? agentSlug : senderId;
  const badgeText = rawBadgeText === 'default-agy' || rawBadgeText === 'default-claude' ? 'default' : rawBadgeText;
  return (
    <div className="mbot-msg-meta">
      {!isUser ? (
        <span className="mbot-avatar mbot-avatar--inline" style={getPartnerAvatarStyle(senderId)} aria-hidden="true">
          {getPartnerInitials(senderLabel)}
        </span>
      ) : null}
      <span className="mbot-msg-sender">{senderLabel}</span>
      {!isUser && badgeText ? <Badge tone="neutral" size="xs" mono>{badgeText}</Badge> : null}
      {timeLabel ? <span className="mbot-msg-time">{timeLabel}</span> : null}
      {isUser ? (
        <span className="mbot-avatar mbot-avatar--inline mbot-avatar--user" aria-hidden="true">你</span>
      ) : null}
    </div>
  );
}

function MessageThreadFooter({
  conversationId, linkedThread, replyCount,
}: {
  conversationId: string; linkedThread: TopicThreadRecord; replyCount: number;
}) {
  return (
    <button type="button" className="mbot-thread-entry" onClick={() => void daemonStore.openThread(conversationId, linkedThread.id)}>
      <MessagesSquare size={12} aria-hidden="true" />
      <span>{replyCount > 0 ? `${replyCount} 条话题回复 · ${formatMessageTime(linkedThread.updatedAt)}` : `查看话题 · ${linkedThread.title}`}</span>
    </button>
  );
}

function extractMessageImageAttachments(meta?: Record<string, unknown>): ImageAttachment[] {
  const raw = meta?.attachments;
  if (!Array.isArray(raw)) return [];
  const valid: ImageAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mime = typeof rec.mimeType === 'string' ? rec.mimeType.toLowerCase() : '';
    const dataBase64 = typeof rec.dataBase64 === 'string' ? rec.dataBase64 : '';
    if (!(IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mime) || !dataBase64) continue;
    valid.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `att-${i}`,
      ...(typeof rec.name === 'string' && rec.name ? { name: rec.name } : {}),
      mimeType: mime as ImageAttachmentMimeType,
      dataBase64,
    });
  }
  return valid;
}

function MessageAttachmentsGrid({
  attachments, onPreview,
}: {
  attachments: readonly ImageAttachment[]; onPreview: (item: ImageAttachment) => void;
}) {
  return (
    <div className="mbot-msg-attachments">
      {attachments.map((item) => (
        <button key={item.id} type="button" className="mbot-msg-attachment-btn" aria-label={item.name ? `查看大图 ${item.name}` : '查看大图'} onClick={() => onPreview(item)}>
          <img src={`data:${item.mimeType};base64,${item.dataBase64}`} alt={item.name ?? '图片附件'} className="mbot-msg-attachment-img" />
        </button>
      ))}
    </div>
  );
}

function MessageImageLightbox({ attachment, onClose }: { attachment: ImageAttachment | null; onClose: () => void }) {
  useEffect(() => {
    if (!attachment) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [attachment, onClose]);

  if (!attachment) return null;
  return (
    <div className="mbot-lightbox-backdrop" role="dialog" aria-modal="true" aria-label="图片预览" onClick={onClose}>
      <div className="mbot-lightbox-content" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="mbot-lightbox-close" aria-label="关闭图片预览" onClick={onClose}><X size={18} aria-hidden="true" /></button>
        <img src={`data:${attachment.mimeType};base64,${attachment.dataBase64}`} alt={attachment.name ?? '图片预览'} className="mbot-lightbox-img" />
      </div>
    </div>
  );
}

function isTurnErrorMessage(message: ChatMessageRecord): boolean {
  return message.meta?.kind === 'turn_error';
}

function resolveTurnErrorText(message: ChatMessageRecord): string {
  if (message.content.trim().length > 0) return message.content;
  const metaMsg = message.meta?.message ?? message.meta?.errorMessage;
  if (typeof metaMsg === 'string' && metaMsg.trim().length > 0) return metaMsg;
  return '执行失败，请稍后重试。';
}

function TurnErrorCard({ message }: { message: ChatMessageRecord }) {
  const code = typeof message.meta?.code === 'string' && message.meta.code.trim() ? message.meta.code.trim() : null;
  const text = resolveTurnErrorText(message);
  return (
    <div className="mbot-msg-error-card" role="alert" data-testid="turn-error-card">
      <div className="mbot-msg-error-card__head">
        <AlertTriangle size={14} aria-hidden="true" className="mbot-msg-error-card__icon" />
        <Badge tone="danger" size="xs">执行错误</Badge>
        {code ? <Badge tone="outline" size="xs" mono>{code}</Badge> : null}
      </div>
      <div className="mbot-msg-error-card__body chat-content-text">{text}</div>
    </div>
  );
}

function countContentLines(content: string): number {
  const trimmed = content.trim();
  return trimmed ? trimmed.split(/\r?\n/).length : 0;
}

function shouldClampUserContent(content: string): boolean {
  return content.length > 260 || countContentLines(content) > 5;
}

function MessageContentBubble({
  isUser,
  attachments,
  showProse,
  content,
  onPreview,
}: {
  isUser: boolean;
  attachments: readonly ImageAttachment[];
  showProse: boolean;
  content: string;
  onPreview: (item: ImageAttachment) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!showProse && attachments.length === 0) return null;
  const clampable = isUser && showProse && shouldClampUserContent(content);
  const clamped = clampable && !expanded;
  const lineCount = clampable ? countContentLines(content) : 0;

  return (
    <div className={`mbot-msg-bubble ${isUser ? 'mbot-msg-bubble--user' : 'mbot-msg-bubble--partner'}`}>
      {attachments.length > 0 ? <MessageAttachmentsGrid attachments={attachments} onPreview={onPreview} /> : null}
      {showProse ? (
        <div className={clamped ? 'mbot-msg-user-body--clamped' : undefined}>
          <MarkdownContent content={content} />
        </div>
      ) : null}
      {clampable ? (
        <button
          type="button"
          className="mbot-msg-expand-btn"
          aria-expanded={expanded}
          data-testid="user-prompt-expand-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          <span>{expanded ? '收起请求' : `展开全部${lineCount > 1 ? ` (${lineCount} 行)` : ''}`}</span>
        </button>
      ) : null}
    </div>
  );
}

function extractTrajectoryRef(meta?: Record<string, unknown>): MessageTrajectoryRef | null {
  const raw = meta?.trajectoryRef;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const harness = typeof rec.harness === 'string' ? rec.harness.trim() : '';
  const externalSessionId = typeof rec.externalSessionId === 'string' ? rec.externalSessionId.trim() : '';
  if (!harness || !externalSessionId) return null;
  return {
    harness,
    externalSessionId,
    ...(typeof rec.turnId === 'string' ? { turnId: rec.turnId } : {}),
    ...(typeof rec.epochNo === 'number' ? { epochNo: rec.epochNo } : {}),
    ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
  };
}

function PartnerProcessBlock({
  message,
  conversationId,
  threadId,
  senderLabel,
  trajectory,
  isDedicatedPartnerChat,
  onInspectProcess,
}: {
  message: ChatMessageRecord;
  conversationId: string;
  threadId: string | null;
  senderLabel: string;
  trajectory: HistoricalTrajectoryData | null;
  isDedicatedPartnerChat: boolean;
  onInspectProcess?: (message: ChatMessageRecord) => void;
}) {
  const trajectoryRef = extractTrajectoryRef(message.meta);

  if (isDedicatedPartnerChat) {
    const summaryLine = formatProcessSummaryLine(message);
    if (summaryLine) {
      return <ProcessSummaryBar summary={summaryLine} onInspect={() => onInspectProcess?.(message)} />;
    }
    if (trajectory === null && trajectoryRef === null) return null;
  }
  if (trajectory === null && trajectoryRef === null) return null;
  return (
    <HistoricalTrajectoryBlock
      trajectory={trajectory}
      partnerName={senderLabel}
      conversationId={conversationId}
      threadId={threadId}
      messageId={message.id}
      trajectoryRef={trajectoryRef}
    />
  );
}

function SystemMessageRow({ message, isTurnError }: { message: ChatMessageRecord; isTurnError: boolean }) {
  if (isTurnError) {
    return (
      <div className="mbot-msg-row mbot-msg-row--system-error" data-message-id={message.id}>
        <TurnErrorCard message={message} />
      </div>
    );
  }
  return (
    <div className="mbot-msg-row mbot-msg-row--system">
      <span className="mbot-msg-system-pill chat-content-text">{message.content}</span>
    </div>
  );
}

function MessagePrimaryBody({
  isUser, isTurnError, editing, message, attachments, showProse, conversationId, threadId, onPreview, onCloseEdit,
}: {
  isUser: boolean; isTurnError: boolean; editing: boolean; message: ChatMessageRecord;
  attachments: readonly ImageAttachment[]; showProse: boolean; conversationId: string; threadId: string | null;
  onPreview: (item: ImageAttachment) => void; onCloseEdit: () => void;
}) {
  if (isTurnError) return <TurnErrorCard message={message} />;
  if (isUser && editing) {
    return (
      <InlineUserMessageEditor
        conversationId={conversationId} threadId={threadId} messageId={message.id} initialContent={message.content} onClose={onCloseEdit}
      />
    );
  }
  return <MessageContentBubble isUser={isUser} attachments={attachments} showProse={showProse} content={message.content} onPreview={onPreview} />;
}

export function MessageBubble(props: MessageBubbleProps) {
  const {
    message, conversationId, threadId, senderLabel, linkedThread,
    linkedThreadReplyCount = 0, compact = false, isDedicatedPartnerChat = false, onInspectProcess,
  } = props;
  const [previewAttachment, setPreviewAttachment] = useState<ImageAttachment | null>(null);
  const [editing, setEditing] = useState(false);
  const [rewindOpen, setRewindOpen] = useState(false);
  const isTurnError = isTurnErrorMessage(message);
  if (!isTurnError && isSuppressedPartnerMessage(message)) return null;
  if (message.senderKind === 'system') return <SystemMessageRow message={message} isTurnError={isTurnError} />;

  const isUser = message.senderKind === 'user';
  const avatarClass = `mbot-avatar ${compact ? 'mbot-avatar--compact' : ''} ${isUser ? 'mbot-avatar--user' : ''}`;
  const trajectory = !isUser ? extractHistoricalTrajectory(message) : null;
  const attachments = extractMessageImageAttachments(message.meta);
  const trimmedProse = message.content.trim();
  const showProse = trimmedProse.length > 0 && (isUser || trimmedProse !== 'NO_REPLY');
  const copySource = isTurnError ? resolveTurnErrorText(message) : buildFallbackText(message, trajectory);

  return (
    <article className={`mbot-msg-row ${isUser ? 'mbot-msg-row--user' : 'mbot-msg-row--partner'}`} data-message-id={message.id}>
      {!isUser ? <div className={avatarClass} style={getPartnerAvatarStyle(message.senderId)} aria-hidden="true">{getPartnerInitials(senderLabel)}</div> : null}
      <div className="mbot-msg-body">
        <MessageHeaderRow isUser={isUser} senderLabel={senderLabel} senderId={message.senderId} agentSlug={trajectory?.agentSlug} timeLabel={formatMessageTime(message.createdAt)} />
        {!isUser ? (
          <PartnerProcessBlock
            message={message} conversationId={conversationId} threadId={threadId} senderLabel={senderLabel} trajectory={trajectory}
            isDedicatedPartnerChat={isDedicatedPartnerChat} onInspectProcess={onInspectProcess}
          />
        ) : null}
        <MessagePrimaryBody
          isUser={isUser} isTurnError={isTurnError} editing={editing} message={message} attachments={attachments}
          showProse={showProse} conversationId={conversationId} threadId={threadId} onPreview={setPreviewAttachment} onCloseEdit={() => setEditing(false)}
        />
        {threadId === null && linkedThread ? <MessageThreadFooter conversationId={conversationId} linkedThread={linkedThread} replyCount={linkedThreadReplyCount} /> : null}
        {!editing ? (
          <MessageActionBar
            message={message} copySource={copySource} conversationId={conversationId} threadId={threadId}
            hasThread={Boolean(linkedThread)} onStartEdit={() => setEditing(true)} onOpenRewind={() => setRewindOpen(true)}
          />
        ) : null}
      </div>
      {isUser ? <div className={avatarClass} aria-hidden="true">你</div> : null}
      <MessageImageLightbox attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />
      {isUser && rewindOpen ? <RewindConfirmDialog open={rewindOpen} conversationId={conversationId} threadId={threadId} targetMessageId={message.id} onClose={() => setRewindOpen(false)} /> : null}
    </article>
  );
}
