/**
 * Purpose: Compact icon-only primary hover toolbar and overflow popover for chat messages.
 * Context: Shows only high-frequency actions inline (copy, quote, user edit, more) and groups secondary actions in the overflow menu.
 * Exports/Usage: Export MessageActionBar, MessageActionBarProps, and formatMessageTimestamp from './MessageActionBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/deepLinks.ts.
 */
import { useCallback, useRef, useState } from 'react';
import {
  Check,
  Copy,
  GitBranch,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Quote,
  RotateCcw,
  Terminal,
} from 'lucide-react';
import { showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ChatMessageRecord } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { executeForkConversationAction } from './RewindConfirmDialog.tsx';
import './messageActionBar.css';

export interface MessageActionBarProps {
  message: ChatMessageRecord;
  copySource: string;
  conversationId: string;
  threadId: string | null;
  hasThread: boolean;
  canInspectProcess?: boolean;
  initialMoreOpen?: boolean;
  onInspectProcess?: () => void;
  onStartEdit: () => void;
  onOpenRewind: () => void;
  onForkFromMessage?: (message: ChatMessageRecord) => void | Promise<void>;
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

export function formatMessageTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso || '';
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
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

function useMessageCopyActions(params: {
  conversationId: string;
  messageId: string;
  threadId: string | null;
  copySource: string;
  closeMore: () => void;
}) {
  const { conversationId, messageId, threadId, copySource, closeMore } = params;
  const [copied, setCopied] = useState(false);

  const handleCopyText = () => {
    closeMore();
    if (!copySource) return;
    void copyTextToClipboard(copySource).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  const handleCopyLink = () => {
    closeMore();
    const link = buildMbotChatProtocolUrl({ conversationId, messageId, threadId });
    void copyTextToClipboard(link).then((ok) => {
      if (!ok) return;
      showToast({ kind: 'success', title: '已复制 mbot:// 链接' });
    });
  };

  return { copied, handleCopyText, handleCopyLink };
}

function useMessageForkAction(params: {
  conversationId: string;
  threadId: string | null;
  messageId: string;
  closeMore: () => void;
}) {
  const { conversationId, threadId, messageId, closeMore } = params;
  const [forking, setForking] = useState(false);

  const handleFork = async (): Promise<void> => {
    if (forking) return;
    closeMore();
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

  return { forking, handleFork };
}

interface OverflowMenuProps {
  threadId: string | null;
  hasThread: boolean;
  isUser: boolean;
  canForkOrLink: boolean;
  canInspectProcess: boolean;
  forking: boolean;
  createdAt: string;
  onOpenThread: () => void;
  onInspectProcess?: () => void;
  onCopyLink: () => void;
  onOpenRewind: () => void;
  onFork: () => void;
  onForkFromMessage?: () => void;
}

function OverflowPrimaryGroup(props: {
  threadId: string | null;
  hasThread: boolean;
  canInspectProcess: boolean;
  canForkOrLink: boolean;
  onOpenThread: () => void;
  onInspectProcess?: () => void;
  onCopyLink: () => void;
}) {
  return (
    <>
      {props.threadId === null ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-menu-thread" onClick={props.onOpenThread}>
          <MessageSquarePlus size={13} aria-hidden="true" />
          <span>{props.hasThread ? '查看话题' : '开启话题'}</span>
        </button>
      ) : null}
      {props.canInspectProcess && props.onInspectProcess ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="action-inspect-process-btn" onClick={props.onInspectProcess}>
          <Terminal size={13} aria-hidden="true" />
          <span>看过程</span>
        </button>
      ) : null}
      {props.canForkOrLink ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-menu-copy-link" onClick={props.onCopyLink}>
          <Link2 size={13} aria-hidden="true" />
          <span>复制消息链接</span>
        </button>
      ) : null}
    </>
  );
}

function OverflowHistoryGroup(props: {
  isUser: boolean;
  canForkOrLink: boolean;
  forking: boolean;
  onOpenRewind: () => void;
  onFork: () => void;
  onForkFromMessage?: () => void;
}) {
  if (!props.isUser && !props.canForkOrLink && !props.onForkFromMessage) return null;
  return (
    <>
      <div className="mbot-msg-more-menu__divider" role="separator" />
      {props.isUser ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-action-rewind" onClick={props.onOpenRewind}>
          <RotateCcw size={13} aria-hidden="true" />
          <span>回退</span>
        </button>
      ) : null}
      {props.onForkFromMessage ? (
        <button
          type="button"
          role="menuitem"
          className="mbot-msg-more-menu__item"
          disabled={props.forking}
          data-testid="msg-action-fork-from-message"
          onClick={props.onForkFromMessage}
        >
          <GitBranch size={13} aria-hidden="true" />
          <span>从此处分叉新会话</span>
        </button>
      ) : null}
      {props.canForkOrLink ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" disabled={props.forking} data-testid="msg-action-fork" onClick={props.onFork}>
          <GitBranch size={13} aria-hidden="true" />
          <span>{props.forking ? '分叉中...' : '分叉'}</span>
        </button>
      ) : null}
    </>
  );
}

export function MessageMorePopover(props: OverflowMenuProps) {
  const timestamp = formatMessageTimestamp(props.createdAt);
  return (
    <div className="mbot-msg-more-menu" role="menu" aria-label="更多消息操作">
      <OverflowPrimaryGroup
        threadId={props.threadId}
        hasThread={props.hasThread}
        canInspectProcess={props.canInspectProcess}
        canForkOrLink={props.canForkOrLink}
        onOpenThread={props.onOpenThread}
        onInspectProcess={props.onInspectProcess}
        onCopyLink={props.onCopyLink}
      />
      <OverflowHistoryGroup
        isUser={props.isUser}
        canForkOrLink={props.canForkOrLink}
        forking={props.forking}
        onOpenRewind={props.onOpenRewind}
        onFork={props.onFork}
        onForkFromMessage={props.onForkFromMessage}
      />
      {timestamp ? (
        <>
          <div className="mbot-msg-more-menu__divider" role="separator" />
          <div className="mbot-msg-more-menu__meta">{timestamp}</div>
        </>
      ) : null}
    </div>
  );
}

function MessageMoreMenuButton(props: OverflowMenuProps & { open: boolean; onToggle: () => void; onClose: () => void }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(props.open, wrapRef, props.onClose);
  return (
    <div ref={wrapRef} className="mbot-msg-more-wrap">
      <button
        type="button"
        className="mbot-msg-action-btn mbot-msg-action-btn--icon"
        data-testid="msg-action-more"
        aria-label="更多操作"
        title="更多操作"
        aria-haspopup="menu"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        <MoreHorizontal size={17} strokeWidth={1.9} aria-hidden="true" />
      </button>
      {props.open ? <MessageMorePopover {...props} /> : null}
    </div>
  );
}

function PrimaryInlineActions(props: {
  copySource: string;
  copied: boolean;
  isUser: boolean;
  onCopyText: () => void;
  onQuote: () => void;
  onStartEdit: () => void;
}) {
  return (
    <>
      {props.copySource ? (
        <button
          type="button"
          className={`mbot-msg-action-btn mbot-msg-action-btn--icon${props.copied ? ' mbot-msg-action-btn--copied' : ''}`}
          data-testid="msg-action-copy"
          aria-label={props.copied ? '已复制' : '复制'}
          title={props.copied ? '已复制' : '复制'}
          onClick={props.onCopyText}
        >
          {props.copied ? <Check size={16} strokeWidth={2} aria-hidden="true" /> : <Copy size={16} strokeWidth={1.85} aria-hidden="true" />}
        </button>
      ) : null}
      <button
        type="button"
        className="mbot-msg-action-btn mbot-msg-action-btn--icon"
        data-testid="msg-action-quote"
        aria-label="引用回复"
        title="引用回复"
        onClick={props.onQuote}
      >
        <Quote size={16} strokeWidth={1.85} aria-hidden="true" />
      </button>
      {props.isUser ? (
        <button
          type="button"
          className="mbot-msg-action-btn mbot-msg-action-btn--icon"
          data-testid="msg-action-edit"
          aria-label="编辑"
          title="编辑"
          onClick={props.onStartEdit}
        >
          <Pencil size={16} strokeWidth={1.85} aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}

export function MessageActionBar({
  message, copySource, conversationId, threadId, hasThread, canInspectProcess = false, initialMoreOpen = false,
  onInspectProcess, onStartEdit, onOpenRewind, onForkFromMessage,
}: MessageActionBarProps) {
  const [moreOpen, setMoreOpen] = useState(initialMoreOpen);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  const { copied, handleCopyText, handleCopyLink } = useMessageCopyActions({
    conversationId, messageId: message.id, threadId, copySource, closeMore,
  });
  const { forking, handleFork } = useMessageForkAction({
    conversationId, threadId, messageId: message.id, closeMore,
  });
  const isUser = message.senderKind === 'user';
  const canForkOrLink = isUser || message.senderKind === 'partner';

  return (
    <div className={`mbot-msg-actions${moreOpen ? ' mbot-msg-actions--menu-open' : ''}`} role="toolbar" aria-label="消息操作">
      <PrimaryInlineActions
        copySource={copySource}
        copied={copied}
        isUser={isUser}
        onCopyText={handleCopyText}
        onQuote={() => triggerReplyQuote(message, copySource, conversationId, threadId)}
        onStartEdit={onStartEdit}
      />
      <MessageMoreMenuButton
        open={moreOpen}
        threadId={threadId}
        hasThread={hasThread}
        isUser={isUser}
        canForkOrLink={canForkOrLink}
        canInspectProcess={canInspectProcess}
        forking={forking}
        createdAt={message.createdAt}
        onToggle={() => setMoreOpen((v) => !v)}
        onClose={closeMore}
        onOpenThread={() => { closeMore(); triggerOpenThread(message.id, copySource, conversationId); }}
        onInspectProcess={onInspectProcess ? () => { closeMore(); onInspectProcess(); } : undefined}
        onCopyLink={handleCopyLink}
        onOpenRewind={() => { closeMore(); onOpenRewind(); }}
        onFork={() => void handleFork()}
        onForkFromMessage={onForkFromMessage ? () => { closeMore(); void onForkFromMessage(message); } : undefined}
      />
    </div>
  );
}
