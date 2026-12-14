/**
 * Purpose: User, partner, and system chat message row with frameless historical trajectory parity and hover actions.
 * Context: Renders inside ScopeMessageStream; shares one partner avatar across trajectory and final prose per Cindy chat-surfaces.md.
 * Exports/Usage: Import MessageBubble and MessageBubbleProps from './MessageBubble.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../types/index.ts, ./MarkdownContent.tsx, ./MessageTrajectory.tsx.
 */
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, ChevronDown, ChevronRight, MessagesSquare, X,
} from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractHistoricalTrajectory,
  extractTrajectorySegments,
  IMAGE_ATTACHMENT_MIME_TYPES,
  toScopeKey,
  type ChatMessageRecord,
  type HistoricalTrajectoryData,
  type ImageAttachment,
  type ImageAttachmentMimeType,
  type MessageTrajectoryRef,
  type NormalizedToolCall,
  type TopicThreadRecord,
  type TurnTrajectorySegment,
} from '../../types/index.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { startMessageEdit, useIsMessageEditTarget } from '../composer/messageEditStore.ts';
import { EpochRolloverNotice, isEpochRolloverMessage } from './EpochRolloverNotice.tsx';
import { extractFederatedMessageBadge } from '../federation/federatedMentionHelpers.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { MessageActionBar } from './MessageActionBar.tsx';
import { RewindConfirmDialog } from './RewindConfirmDialog.tsx';
import {
  extractTrajectoryRef,
  partitionSettledSegments,
  SettledExecutionSummary,
} from './SettledExecutionSummary.tsx';
import { ModelFallbackNoticeBadge, TurnReauthBanner } from './TurnDiagnosticBanners.tsx';
import { formatMessageTime, formatQueuedTimeTooltip } from './timelineMerge.ts';
import { isSuppressedPartnerMessage, summarizeStepGroup } from './trajectoryModel.ts';
import './chat.css';
import './interleavedSegments.css';

export interface MessageBubbleProps {
  message: ChatMessageRecord;
  conversationId: string;
  threadId: string | null;
  senderLabel: string;
  linkedThread?: TopicThreadRecord;
  linkedThreadReplyCount?: number;
  compact?: boolean;
  isDedicatedPartnerChat?: boolean;
  highlighted?: boolean;
  isMidTurnSteer?: boolean;
  onInspectProcess?: (message: ChatMessageRecord) => void;
}

function buildFallbackText(message: ChatMessageRecord, trajectory: HistoricalTrajectoryData | null): string {
  if (message.content.trim().length > 0) return message.content;
  if (!trajectory) return '';
  return trajectory.toolCalls.length > 0 ? summarizeStepGroup(trajectory.toolCalls) : trajectory.thinking.trim();
}

function resolvePartnerBadgeText(isUser: boolean, senderId: string, agentSlug?: string | null): string | null {
  if (isUser) return null;
  const raw = agentSlug && agentSlug !== senderId ? agentSlug : senderId;
  if (raw === 'default-agy' || raw === 'default-claude') return 'default';
  return raw || null;
}

function MessageHeaderRow({
  message, isUser, senderLabel, senderId, avatar, avatarColor, agentSlug, timeLabel, timeTitle, isEditingTarget, showSteerBadge,
}: {
  message: ChatMessageRecord; isUser: boolean; senderLabel: string; senderId: string; avatar?: string | null; avatarColor?: string | null;
  agentSlug?: string | null; timeLabel: string; timeTitle?: string; isEditingTarget: boolean; showSteerBadge: boolean;
}) {
  const badgeText = resolvePartnerBadgeText(isUser, senderId, agentSlug);
  const fedBadge = extractFederatedMessageBadge(message);
  return (
    <div className="mbot-msg-meta">
      {!isUser ? <EntityAvatar id={senderId} name={senderLabel} avatar={avatar} avatarColor={avatarColor} size="xs" className="mbot-avatar--inline" /> : null}
      <span className="mbot-msg-sender">{senderLabel}</span>
      {badgeText ? <Badge tone="neutral" size="xs" mono>{badgeText}</Badge> : null}
      {fedBadge ? <Badge tone={fedBadge.kind === 'remote_human' ? 'info' : 'accent'} size="xs" className="mbot-msg-fed-pill" data-testid="federated-actor-badge">{fedBadge.label}</Badge> : null}
      {showSteerBadge ? <span className="mbot-steer-badge" data-testid="steer-badge">中途引导</span> : null}
      {isEditingTarget ? <Badge tone="info" size="xs">正在编辑</Badge> : null}
      {timeLabel ? <span className="mbot-msg-time" title={timeTitle}>{timeLabel}</span> : null}
      {isUser ? <span className="mbot-avatar mbot-avatar--inline mbot-avatar--user" aria-hidden="true">你</span> : null}
    </div>
  );
}

function MessageThreadFooter({
  conversationId, threadId, linkedThread, replyCount,
}: {
  conversationId: string; threadId: string | null; linkedThread?: TopicThreadRecord; replyCount: number;
}) {
  if (threadId !== null || !linkedThread) return null;
  return (
    <button type="button" className="mbot-thread-entry" onClick={() => void daemonStore.openThread(conversationId, linkedThread.id)}>
      <MessagesSquare size={12} aria-hidden="true" />
      <span>{replyCount > 0 ? `${replyCount} 条话题回复 · ${formatMessageTime(linkedThread.updatedAt)}` : `查看话题 · ${linkedThread.title}`}</span>
    </button>
  );
}

function readNonEmptyStr(val: unknown): string | undefined {
  return typeof val === 'string' && val ? val : undefined;
}

function parseOneImageAttachment(item: unknown, idx: number): ImageAttachment | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const mime = (readNonEmptyStr(rec.mimeType) ?? '').toLowerCase();
  const dataBase64 = readNonEmptyStr(rec.dataBase64);
  if (!dataBase64 || !(IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mime)) return null;
  const id = readNonEmptyStr(rec.id) ?? `att-${idx}`;
  const name = readNonEmptyStr(rec.name);
  return { id, ...(name ? { name } : {}), mimeType: mime as ImageAttachmentMimeType, dataBase64 };
}

function extractMessageImageAttachments(meta?: Record<string, unknown>): ImageAttachment[] {
  const raw = meta?.attachments;
  if (!Array.isArray(raw)) return [];
  const valid: ImageAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = parseOneImageAttachment(raw[i], i);
    if (parsed) valid.push(parsed);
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

function readTurnErrorCode(message: ChatMessageRecord): string | null {
  const raw = message.meta?.code ?? message.meta?.errorCode ?? message.meta?.authDiagnostics?.code;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function TurnErrorCard({ message }: { message: ChatMessageRecord }) {
  const code = readTurnErrorCode(message);
  const text = resolveTurnErrorText(message);
  return (
    <div className="mbot-msg-error-card" role="alert" data-testid="turn-error-card">
      <div className="mbot-msg-error-card__head">
        <AlertTriangle size={14} aria-hidden="true" className="mbot-msg-error-card__icon" />
        <Badge tone="danger" size="xs">执行错误</Badge>
        {code ? <Badge tone="outline" size="xs" mono>{code}</Badge> : null}
      </div>
      <div className="mbot-msg-error-card__body chat-content-text">{text}</div>
      <TurnReauthBanner message={message} />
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

function UserPromptExpandButton({
  expanded,
  lineCount,
  onToggle,
}: {
  expanded: boolean;
  lineCount: number;
  onToggle: () => void;
}) {
  const collapsedLabel = `展开全部${lineCount > 1 ? ` (${lineCount} 行)` : ''}`;
  return (
    <button
      type="button"
      className="mbot-msg-expand-btn"
      aria-expanded={expanded}
      data-testid="user-prompt-expand-toggle"
      onClick={onToggle}
    >
      {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
      <span>{expanded ? '收起请求' : collapsedLabel}</span>
    </button>
  );
}

function BubbleProseBody({ showProse, clamped, content }: { showProse: boolean; clamped: boolean; content: string }) {
  if (!showProse) return null;
  return <div className={clamped ? 'mbot-msg-user-body--clamped' : undefined}><MarkdownContent content={content} /></div>;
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
  const bubbleClass = isUser ? 'mbot-msg-bubble mbot-msg-bubble--user' : 'mbot-msg-bubble mbot-msg-bubble--partner';

  return (
    <div className={bubbleClass}>
      {attachments.length > 0 ? <MessageAttachmentsGrid attachments={attachments} onPreview={onPreview} /> : null}
      <BubbleProseBody showProse={showProse} clamped={clampable && !expanded} content={content} />
      {clampable ? <UserPromptExpandButton expanded={expanded} lineCount={countContentLines(content)} onToggle={() => setExpanded((v) => !v)} /> : null}
    </div>
  );
}

function SystemMessageRow({
  message,
  isTurnError,
  highlighted,
}: {
  message: ChatMessageRecord;
  isTurnError: boolean;
  highlighted: boolean;
}) {
  if (isEpochRolloverMessage(message)) return <EpochRolloverNotice message={message} highlighted={highlighted} />;
  const hlClass = highlighted ? ' mbot-msg-row--deep-link-highlight' : '';
  if (isTurnError) {
    return (
      <div className={`mbot-msg-row mbot-msg-row--system-error${hlClass}`} data-message-id={message.id}>
        <TurnErrorCard message={message} />
      </div>
    );
  }
  return (
    <div className={`mbot-msg-row mbot-msg-row--system${hlClass}`} data-message-id={message.id}>
      <span className="mbot-msg-system-pill chat-content-text">{message.content}</span>
    </div>
  );
}

function MessagePrimaryBody({
  isUser, isTurnError, message, proseContent, attachments, showProse, onPreview,
}: {
  isUser: boolean; isTurnError: boolean; message: ChatMessageRecord; proseContent: string;
  attachments: readonly ImageAttachment[]; showProse: boolean; onPreview: (item: ImageAttachment) => void;
}) {
  if (isTurnError) return <TurnErrorCard message={message} />;
  return <MessageContentBubble isUser={isUser} attachments={attachments} showProse={showProse} content={proseContent} onPreview={onPreview} />;
}

function resolveMessageRowClasses(isUser: boolean, compact: boolean, isEditingTarget: boolean, highlighted: boolean) {
  const rowClass = `mbot-msg-row ${isUser ? 'mbot-msg-row--user' : 'mbot-msg-row--partner'}${isEditingTarget ? ' mbot-msg-row--editing' : ''}${highlighted ? ' mbot-msg-row--deep-link-highlight' : ''}`;
  const avatarClass = `mbot-avatar${compact ? ' mbot-avatar--compact' : ''}${isUser ? ' mbot-avatar--user' : ''}`;
  return { rowClass, avatarClass };
}

function indexTrajectoryToolCalls(trajectory: HistoricalTrajectoryData | null): Record<string, NormalizedToolCall> {
  if (!trajectory) return {};
  const byId: Record<string, NormalizedToolCall> = {};
  for (const call of trajectory.toolCalls) byId[call.toolCallId] = call;
  return byId;
}

function hasPartnerProcessContent(
  trajectory: HistoricalTrajectoryData | null,
  processSegments: readonly TurnTrajectorySegment[],
  trajectoryRef: MessageTrajectoryRef | null,
): boolean {
  if (trajectoryRef !== null || processSegments.length > 0) return true;
  if (!trajectory) return false;
  return trajectory.toolCalls.length > 0 || trajectory.thinking.trim().length > 0;
}

function resolvePartnerProseSegments(message: ChatMessageRecord, isUser: boolean) {
  if (isUser) return { processSegments: [] as TurnTrajectorySegment[], rawProse: message.content };
  const segments = extractTrajectorySegments(message.meta?.trajectory);
  const { processSegments, finalProse } = partitionSettledSegments(segments, message.content);
  return { processSegments, rawProse: finalProse };
}

function isSyntheticToolPlaceholderProse(
  isUser: boolean,
  rawProse: string,
  trajectory: HistoricalTrajectoryData | null,
): boolean {
  if (isUser || !trajectory || trajectory.toolCalls.length === 0) return false;
  return /^\[Executed \d+ tool steps?\]$/i.test(rawProse.trim());
}

function resolveProseAndCopy(
  message: ChatMessageRecord,
  isUser: boolean,
  isTurnError: boolean,
  trajectory: HistoricalTrajectoryData | null,
) {
  const { processSegments, rawProse } = resolvePartnerProseSegments(message, isUser);
  const proseContent = isSyntheticToolPlaceholderProse(isUser, rawProse, trajectory) ? '' : rawProse;
  const trimmedProse = proseContent.trim();
  const showProse = trimmedProse.length > 0 && (isUser || trimmedProse !== 'NO_REPLY');
  const copySource = isTurnError
    ? resolveTurnErrorText(message)
    : (trimmedProse.length > 0 ? proseContent : buildFallbackText(message, trajectory));
  return { processSegments, proseContent, showProse, copySource };
}

function resolveMessageBubbleViewModel(
  message: ChatMessageRecord,
  compact: boolean,
  isTurnError: boolean,
  isEditTarget: boolean,
  highlighted: boolean,
  isMidTurnSteer: boolean,
) {
  const isUser = message.senderKind === 'user';
  const isEditingTarget = isUser && isEditTarget;
  const trajectory = isUser ? null : extractHistoricalTrajectory(message);
  const trajectoryRef = isUser ? null : extractTrajectoryRef(message.meta);
  const prose = resolveProseAndCopy(message, isUser, isTurnError, trajectory);
  const hasAnyProcess = !isUser && !isTurnError && hasPartnerProcessContent(trajectory, prose.processSegments, trajectoryRef);
  const showSteerBadge = isUser && Boolean(isMidTurnSteer || message.meta?.deliveryMode === 'steer');
  const { rowClass, avatarClass } = resolveMessageRowClasses(isUser, compact, isEditingTarget, highlighted);
  return {
    isUser, isEditingTarget, trajectory, trajectoryRef,
    ...prose, hasAnyProcess, showSteerBadge, rowClass, avatarClass,
  };
}

function MessageBubbleContent(props: {
  isUser: boolean;
  isTurnError: boolean;
  message: ChatMessageRecord;
  conversationId: string;
  threadId: string | null;
  senderLabel: string;
  trajectory: HistoricalTrajectoryData | null;
  trajectoryRef: MessageTrajectoryRef | null;
  processSegments: readonly TurnTrajectorySegment[];
  hasAnyProcess: boolean;
  proseContent: string;
  attachments: readonly ImageAttachment[];
  showProse: boolean;
  compact: boolean;
  onInspect?: () => void;
  onPreview: (item: ImageAttachment) => void;
}) {
  const {
    isUser, isTurnError, message, conversationId, threadId, senderLabel, trajectory, trajectoryRef,
    processSegments, hasAnyProcess, proseContent, attachments, showProse, compact, onInspect, onPreview,
  } = props;
  const toolCallsById = useMemo(() => indexTrajectoryToolCalls(trajectory), [trajectory]);
  return (
    <>
      {hasAnyProcess ? (
        <SettledExecutionSummary
          message={message}
          conversationId={conversationId}
          threadId={threadId}
          senderLabel={senderLabel}
          trajectory={trajectory}
          trajectoryRef={trajectoryRef}
          processSegments={processSegments}
          toolCallsById={toolCallsById}
          compact={compact}
          onInspect={onInspect}
        />
      ) : null}
      <MessagePrimaryBody
        isUser={isUser} isTurnError={isTurnError} message={message} proseContent={proseContent}
        attachments={attachments} showProse={showProse} onPreview={onPreview}
      />
      {!isUser && !isTurnError ? <ModelFallbackNoticeBadge message={message} /> : null}
    </>
  );
}

function useMessageBubbleHandlers(props: MessageBubbleProps, isTurnError: boolean, isEditTarget: boolean) {
  const { message, conversationId, threadId, compact = false, highlighted = false, isMidTurnSteer = false, onInspectProcess } = props;
  const vm = useMemo(
    () => resolveMessageBubbleViewModel(message, compact, isTurnError, isEditTarget, highlighted, isMidTurnSteer),
    [message, compact, isTurnError, isEditTarget, highlighted, isMidTurnSteer],
  );
  const attachments = useMemo(() => extractMessageImageAttachments(message.meta), [message.meta]);
  const handleInspect = useMemo(() => (onInspectProcess ? () => onInspectProcess(message) : undefined), [onInspectProcess, message]);
  const handleStartEdit = useCallback(
    () => startMessageEdit({ conversationId, threadId, messageId: message.id, text: message.content }),
    [conversationId, threadId, message.id, message.content],
  );
  return { vm, attachments, handleInspect, handleStartEdit };
}

export const MessageBubble = memo(function MessageBubble(props: MessageBubbleProps) {
  const { message, conversationId, threadId, senderLabel, linkedThread, linkedThreadReplyCount = 0, compact = false, highlighted = false } = props;
  const [previewAttachment, setPreviewAttachment] = useState<ImageAttachment | null>(null);
  const [rewindOpen, setRewindOpen] = useState(false);
  const isEditTarget = useIsMessageEditTarget(toScopeKey(conversationId, threadId), message.id);
  const partnerAvatar = useDaemonStore((s) => s.partners.find((p) => p.partnerId === message.senderId)?.avatar);
  const partnerAvatarColor = useDaemonStore((s) => s.partners.find((p) => p.partnerId === message.senderId)?.avatarColor);
  const isTurnError = isTurnErrorMessage(message);
  const { vm, attachments, handleInspect, handleStartEdit } = useMessageBubbleHandlers(props, isTurnError, isEditTarget);
  const handleOpenRewind = useCallback(() => setRewindOpen(true), []);
  const handleClosePreview = useCallback(() => setPreviewAttachment(null), []);
  const handleCloseRewind = useCallback(() => setRewindOpen(false), []);

  if (!isTurnError && isSuppressedPartnerMessage(message)) return null;
  if (message.senderKind === 'system') return <SystemMessageRow message={message} isTurnError={isTurnError} highlighted={highlighted} />;

  return (
    <article className={vm.rowClass} data-message-id={message.id}>
      {!vm.isUser ? <EntityAvatar id={message.senderId} name={senderLabel} avatar={partnerAvatar} avatarColor={partnerAvatarColor} size={compact ? 'xs' : 'sm'} className={vm.avatarClass} /> : null}
      <div className="mbot-msg-body">
        <MessageHeaderRow
          message={message} isUser={vm.isUser} senderLabel={senderLabel} senderId={message.senderId} avatar={partnerAvatar} avatarColor={partnerAvatarColor}
          agentSlug={vm.trajectory?.agentSlug} timeLabel={formatMessageTime(message.createdAt)} timeTitle={formatQueuedTimeTooltip(message)} isEditingTarget={vm.isEditingTarget} showSteerBadge={vm.showSteerBadge}
        />
        <MessageBubbleContent
          isUser={vm.isUser} isTurnError={isTurnError} message={message} conversationId={conversationId}
          threadId={threadId} senderLabel={senderLabel} trajectory={vm.trajectory} trajectoryRef={vm.trajectoryRef}
          processSegments={vm.processSegments} hasAnyProcess={vm.hasAnyProcess} proseContent={vm.proseContent}
          attachments={attachments} showProse={vm.showProse} compact={compact}
          onInspect={handleInspect} onPreview={setPreviewAttachment}
        />
        <MessageThreadFooter conversationId={conversationId} threadId={threadId} linkedThread={linkedThread} replyCount={linkedThreadReplyCount} />
        <MessageActionBar
          message={message} copySource={vm.copySource} conversationId={conversationId} threadId={threadId}
          hasThread={Boolean(linkedThread)} canInspectProcess={vm.hasAnyProcess && Boolean(handleInspect)}
          onInspectProcess={handleInspect} onStartEdit={handleStartEdit} onOpenRewind={handleOpenRewind}
        />
      </div>
      {vm.isUser ? <div className={vm.avatarClass} aria-hidden="true">你</div> : null}
      <MessageImageLightbox attachment={previewAttachment} onClose={handleClosePreview} />
      {vm.isUser && rewindOpen ? <RewindConfirmDialog open={rewindOpen} conversationId={conversationId} threadId={threadId} targetMessageId={message.id} onClose={handleCloseRewind} /> : null}
    </article>
  );
});
