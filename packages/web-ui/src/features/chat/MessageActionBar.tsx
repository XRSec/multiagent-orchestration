/**
 * Purpose: Compact icon-only primary hover toolbar and overflow popover for chat messages.
 * Context: Shows only high-frequency actions inline (copy, quote, user edit, more) and groups secondary actions in the overflow menu.
 * Exports/Usage: Export MessageActionBar, MessageActionBarProps, and formatMessageTimestamp from './MessageActionBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/deepLinks.ts.
 */
import { createContext, useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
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
import { formatLocaleDateTime, i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ChatMessageRecord } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { executeForkConversationAction } from './RewindConfirmDialog.tsx';
import './messageActionBar.css';

export interface MessageActionBarProps {
  children?: ReactNode;
  message: ChatMessageRecord;
  copySource: string;
  conversationId: string;
  threadId: string | null;
  hasThread: boolean;
  isGroup?: boolean;
  canInspectProcess?: boolean;
  initialMoreOpen?: boolean;
  onInspectProcess?: () => void;
  onStartEdit: () => void;
  onOpenRewind: () => void;
  onForkFromMessage?: (message: ChatMessageRecord) => void | Promise<void>;
}

function buildExcerpt(raw: string, maxLen = 96): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return i18n.t('chat:message.excerptFallback');
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function deriveThreadTitle(raw: string): string {
  const firstLine = (raw.trim().split('\n')[0] ?? '').replace(/^[#>*`\s]+/, '').trim();
  if (!firstLine) return i18n.t('chat:message.newThreadTitle');
  return firstLine.length <= 40 ? firstLine : `${firstLine.slice(0, 39)}…`;
}

export function formatMessageTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso || '';
  return formatLocaleDateTime(ts);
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
      showToast({ kind: 'success', title: i18n.t('chat:message.copiedMbotLink') });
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
  canCopyLink: boolean;
  canFork: boolean;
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

export function OverflowPrimaryGroup(props: {
  threadId: string | null;
  hasThread: boolean;
  canInspectProcess: boolean;
  canCopyLink: boolean;
  onOpenThread: () => void;
  onInspectProcess?: () => void;
  onCopyLink: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      {props.threadId === null ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-menu-thread" onClick={props.onOpenThread}>
          <MessageSquarePlus size={13} aria-hidden="true" />
          <span>{props.hasThread ? t('message.viewThread') : t('message.startThread')}</span>
        </button>
      ) : null}
      {props.canInspectProcess && props.onInspectProcess ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="action-inspect-process-btn" onClick={props.onInspectProcess}>
          <Terminal size={13} aria-hidden="true" />
          <span>{t('message.inspectProcess')}</span>
        </button>
      ) : null}
      {props.canCopyLink ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-menu-copy-link" onClick={props.onCopyLink}>
          <Link2 size={13} aria-hidden="true" />
          <span>{t('message.copyLink')}</span>
        </button>
      ) : null}
    </>
  );
}

export function OverflowHistoryGroup(props: {
  isUser: boolean;
  canFork: boolean;
  forking: boolean;
  onOpenRewind: () => void;
  onFork: () => void;
  onForkFromMessage?: () => void;
}) {
  const { t } = useTranslation('chat');
  if (!props.isUser && !props.canFork && !props.onForkFromMessage) return null;
  return (
    <>
      <div className="mbot-msg-more-menu__divider" role="separator" />
      {props.isUser ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-testid="msg-action-rewind" onClick={props.onOpenRewind}>
          <RotateCcw size={13} aria-hidden="true" />
          <span>{t('message.rewind')}</span>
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
          <span>{t('message.forkFromHere')}</span>
        </button>
      ) : null}
      {props.canFork ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" disabled={props.forking} data-testid="msg-action-fork" onClick={props.onFork}>
          <GitBranch size={13} aria-hidden="true" />
          <span>{props.forking ? t('message.forking') : t('message.fork')}</span>
        </button>
      ) : null}
    </>
  );
}

export function MessageMorePopover(props: OverflowMenuProps) {
  const { t } = useTranslation('chat');
  const timestamp = formatMessageTimestamp(props.createdAt);
  return (
    <div className="mbot-msg-more-menu" role="menu" aria-label={t('message.moreMenuAria')}>
      <OverflowPrimaryGroup
        threadId={props.threadId}
        hasThread={props.hasThread}
        canInspectProcess={props.canInspectProcess}
        canCopyLink={props.canCopyLink}
        onOpenThread={props.onOpenThread}
        onInspectProcess={props.onInspectProcess}
        onCopyLink={props.onCopyLink}
      />
      <OverflowHistoryGroup
        isUser={props.isUser}
        canFork={props.canFork}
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
  const { t } = useTranslation('chat');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(props.open, wrapRef, props.onClose);
  return (
    <div ref={wrapRef} className="mbot-msg-more-wrap">
      <button
        type="button"
        className="mbot-msg-action-btn mbot-msg-action-btn--icon"
        data-testid="msg-action-more"
        aria-label={t('message.moreBtnAria')}
        title={t('message.moreBtnAria')}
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

interface PrimaryActionProps {
  copySource: string;
  copied: boolean;
  isUser: boolean;
  onCopyText: () => void;
  onQuote: () => void;
  onStartEdit: () => void;
}

function PrimaryInlineActions(props: PrimaryActionProps) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <>
      {props.copySource ? (
        <button
          type="button"
          className={`mbot-msg-action-btn mbot-msg-action-btn--icon${props.copied ? ' mbot-msg-action-btn--copied' : ''}`}
          data-testid="msg-action-copy"
          aria-label={props.copied ? t('common:copied') : t('common:copy')}
          title={props.copied ? t('common:copied') : t('common:copy')}
          onClick={props.onCopyText}
        >
          {props.copied ? <Check size={16} strokeWidth={2} aria-hidden="true" /> : <Copy size={16} strokeWidth={1.85} aria-hidden="true" />}
        </button>
      ) : null}
      <button
        type="button"
        className="mbot-msg-action-btn mbot-msg-action-btn--icon"
        data-testid="msg-action-quote"
        aria-label={t('chat:message.quoteReply')}
        title={t('chat:message.quoteReply')}
        onClick={props.onQuote}
      >
        <Quote size={16} strokeWidth={1.85} aria-hidden="true" />
      </button>
      {props.isUser ? (
        <button
          type="button"
          className="mbot-msg-action-btn mbot-msg-action-btn--icon"
          data-testid="msg-action-edit"
          aria-label={t('common:edit')}
          title={t('common:edit')}
          onClick={props.onStartEdit}
        >
          <Pencil size={16} strokeWidth={1.85} aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}

interface MessageActions { primary: PrimaryActionProps; overflow: OverflowMenuProps }
export const MessageActionsContext = createContext<MessageActions | null>(null);

function useMessageActions(props: MessageActionBarProps, closeMore: () => void): MessageActions {
  const { message, copySource, conversationId, threadId, hasThread, onStartEdit, onOpenRewind,
    onInspectProcess, onForkFromMessage, canInspectProcess = false } = props;
  const storeIsGroup = useDaemonStore((s) => {
    const conv = s.conversations.find((c) => c.id === conversationId);
    return Boolean(conv && !conv.dedicatedPartnerId?.trim() && conv.kind === 'group');
  });
  const isGroup = props.isGroup ?? storeIsGroup;
  const source = { conversationId, messageId: message.id, threadId, copySource, closeMore };
  const { copied, handleCopyText, handleCopyLink } = useMessageCopyActions(source);
  const { forking, handleFork } = useMessageForkAction(source);
  const isUser = message.senderKind === 'user';
  const canCopyLink = isUser || message.senderKind === 'partner';
  const canFork = !isGroup && canCopyLink;
  return {
    primary: {
      copySource, copied, isUser, onCopyText: handleCopyText, onStartEdit,
      onQuote: () => triggerReplyQuote(message, copySource, conversationId, threadId),
    },
    overflow: {
      threadId, hasThread, isUser, canInspectProcess, forking, createdAt: message.createdAt,
      canCopyLink, canFork,
      onOpenThread: () => { closeMore(); triggerOpenThread(message.id, copySource, conversationId); },
      onInspectProcess: onInspectProcess ? () => { closeMore(); onInspectProcess(); } : undefined,
      onCopyLink: handleCopyLink,
      onOpenRewind: () => { closeMore(); onOpenRewind(); },
      onFork: () => void handleFork(),
      onForkFromMessage: !isGroup && onForkFromMessage ? () => { closeMore(); void onForkFromMessage(message); } : undefined,
    },
  };
}

export function MessageActionBar(props: MessageActionBarProps) {
  const { t } = useTranslation('chat');
  const [moreOpen, setMoreOpen] = useState(props.initialMoreOpen ?? false);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  const actions = useMessageActions(props, closeMore);
  return (
    <>
      <MessageActionsContext.Provider value={actions}>{props.children}</MessageActionsContext.Provider>
      <div className={`mbot-msg-actions${moreOpen ? ' mbot-msg-actions--menu-open' : ''}`} role="toolbar" aria-label={t('message.toolbarAria')}>
        <PrimaryInlineActions {...actions.primary} />
        <MessageMoreMenuButton {...actions.overflow} open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} onClose={closeMore} />
      </div>
    </>
  );
}
