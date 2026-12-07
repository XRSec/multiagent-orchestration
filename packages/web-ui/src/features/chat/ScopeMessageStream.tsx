/**
 * Purpose: Reusable scoped message stream for both root conversations and isolated ThreadDrawer topics.
 * Context: Merges persisted messages, unread NEW divider, active partner micro-trajectories, handoff clusters, and inline permissions.
 * Exports/Usage: Import ScopeMessageStream and ScopeMessageStreamProps from './ScopeMessageStream.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./MessageBubble.tsx, ./TrajectoryTree.tsx, ./InlinePermissionBar.tsx.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type TaskHandoffRecord,
  type TopicThreadRecord,
} from '../../types/index.ts';
import { getPartnerDisplayName, isDedicatedPartnerChat } from '../sidebar/sidebarSelectors.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { MessageBubble } from './MessageBubble.tsx';
import { SessionProcessDrawer } from './SessionProcessDrawer.tsx';
import { HandoffSubagentCluster, PartnerTurnTrajectory } from './TrajectoryTree.tsx';
import { computeUnreadDividerMessageId, isSuppressedPartnerMessage } from './trajectoryModel.ts';
import './chat.css';

export interface ScopeMessageStreamProps {
  conversationId: string;
  threadId?: string | null;
  compact?: boolean;
  renderExtraFooter?: (conversationId: string) => ReactNode;
}

const EMPTY_MESSAGES: ChatMessageRecord[] = [];
const EMPTY_TURNS: Record<string, ActivePartnerTurn> = {};

function findFallbackPermissions(
  tickets: readonly PermissionTicketRecord[],
  activeTurns: readonly ActivePartnerTurn[],
): PermissionTicketRecord[] {
  const partnerIds = new Set(activeTurns.map((t) => t.partnerId));
  const sessionIds = new Set(activeTurns.map((t) => t.daemonSessionId));
  return tickets.filter(
    (t) => t.status === 'pending' && !partnerIds.has(t.partnerId) && !sessionIds.has(t.daemonSessionId),
  );
}

function resolveSenderLabel(msg: ChatMessageRecord, partners: readonly RegisteredPartnerRecord[]): string {
  if (msg.senderKind === 'user') return msg.senderId && msg.senderId !== 'user' ? msg.senderId : '你';
  if (msg.senderKind === 'system') return '系统';
  return getPartnerDisplayName(msg.senderId, partners);
}

function syncPaginationScrollPosition(
  el: HTMLDivElement | null,
  anchorRef: { current: { prevScrollHeight: number; prevScrollTop: number } | null },
  stickToBottom: boolean,
  loadingOlder: boolean,
): void {
  if (!el) return;
  const anchor = anchorRef.current;
  if (anchor) {
    el.scrollTop = Math.max(0, el.scrollHeight - anchor.prevScrollHeight + anchor.prevScrollTop);
    if (!loadingOlder) anchorRef.current = null;
    return;
  }
  if (stickToBottom) el.scrollTop = el.scrollHeight;
}

function useStreamPaginationScroll(input: {
  scopeKey: string;
  conversationId: string;
  normalizedThreadId: string | null;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  firstMessageId: string | null;
  deps: readonly unknown[];
}): {
  scrollRef: RefObject<HTMLDivElement | null>;
  handleScroll: () => void;
  triggerLoadOlder: () => void;
} {
  const { scopeKey, conversationId, normalizedThreadId, hasMoreOlder, loadingOlder, firstMessageId, deps } = input;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const scrollAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  useEffect(() => {
    stickToBottomRef.current = true;
    scrollAnchorRef.current = null;
  }, [scopeKey]);

  const triggerLoadOlder = () => {
    const el = scrollRef.current;
    if (!el || !hasMoreOlder || loadingOlder) return;
    scrollAnchorRef.current = { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop };
    void daemonStore.loadOlderMessages(conversationId, normalizedThreadId);
  };

  useLayoutEffect(() => {
    syncPaginationScrollPosition(scrollRef.current, scrollAnchorRef, stickToBottomRef.current, loadingOlder);
  }, [...deps, firstMessageId, loadingOlder]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    if (el.scrollTop <= 80 && hasMoreOlder && !loadingOlder) triggerLoadOlder();
  };

  return { scrollRef, handleScroll, triggerLoadOlder };
}

interface ScopeStreamViewModel {
  scopeKey: string;
  isDedicatedPartner: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  partners: readonly RegisteredPartnerRecord[];
  partnerNames: Record<string, string>;
  threadByRootId: Map<string, TopicThreadRecord>;
  visibleMessages: ChatMessageRecord[];
  activeTurns: ActivePartnerTurn[];
  scopePermissions: PermissionTicketRecord[];
  scopeHandoffs: TaskHandoffRecord[];
  fallbackPermissions: PermissionTicketRecord[];
  unreadDividerMsgId: string | null;
  messagesByScope: Record<string, ChatMessageRecord[]>;
}

function useScopeStreamModel(conversationId: string, normalizedThreadId: string | null): ScopeStreamViewModel {
  const scopeKey = toScopeKey(conversationId, normalizedThreadId);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const activeTurnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey] ?? EMPTY_TURNS);
  const hasMoreOlder = useDaemonStore((s) => s.hasMoreOlderByScope[scopeKey] ?? false);
  const loadingOlder = useDaemonStore((s) => s.loadingOlderByScope[scopeKey] ?? false);
  const threads = useDaemonStore((s) => s.threadsByConv[conversationId]);
  const partners = useDaemonStore((s) => s.partners);
  const permissions = useDaemonStore((s) => s.permissionsByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const lastReadSeq = useDaemonStore((s) => s.lastReadSeqByConv[conversationId] ?? 0);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const isDedicatedPartner = Boolean(conversation && isDedicatedPartnerChat(conversation));

  const partnerNames = useMemo(
    () => Object.fromEntries(partners.map((p) => [p.partnerId, getPartnerDisplayName(p.partnerId, partners)])),
    [partners],
  );
  const threadByRootId = useMemo(() => new Map((threads ?? []).map((t) => [t.threadRootId, t])), [threads]);
  const visibleMessages = useMemo(() => messages.filter((m) => !isSuppressedPartnerMessage(m)), [messages]);
  const activeTurns = useMemo(
    () => Object.values(activeTurnsMap).sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    [activeTurnsMap],
  );
  const scopePermissions = useMemo(
    () => (permissions ?? []).filter((t) => t.status === 'pending' && (t.threadId ?? null) === normalizedThreadId),
    [permissions, normalizedThreadId],
  );
  const scopeHandoffs = useMemo(
    () => (handoffs ?? []).filter((h) => (h.threadId ?? null) === normalizedThreadId),
    [handoffs, normalizedThreadId],
  );
  const fallbackPermissions = useMemo(
    () => findFallbackPermissions(scopePermissions, activeTurns),
    [scopePermissions, activeTurns],
  );
  const unreadDividerMsgId = computeUnreadDividerMessageId(visibleMessages, lastReadSeq, normalizedThreadId);

  return {
    scopeKey, isDedicatedPartner, hasMoreOlder, loadingOlder, partners, partnerNames, threadByRootId,
    visibleMessages, activeTurns, scopePermissions, scopeHandoffs, fallbackPermissions, unreadDividerMsgId, messagesByScope,
  };
}

function StreamHistoryBanner({
  loadingOlder,
  hasMoreOlder,
  hasMessages,
  onLoadOlder,
}: {
  loadingOlder: boolean;
  hasMoreOlder: boolean;
  hasMessages: boolean;
  onLoadOlder: () => void;
}) {
  if (!hasMessages && !loadingOlder) return null;
  if (loadingOlder) {
    return <div className="mbot-chat-stream__history-banner">加载更早消息...</div>;
  }
  if (hasMoreOlder) {
    return (
      <div className="mbot-chat-stream__history-banner">
        <button type="button" className="mbot-chat-stream__history-btn" onClick={onLoadOlder}>
          加载更早消息
        </button>
      </div>
    );
  }
  return <div className="mbot-chat-stream__history-banner">已加载全部历史</div>;
}

function UnreadMessageDivider() {
  return (
    <div className="mbot-unread-divider" role="separator" aria-label="未读消息分割线">
      <span className="mbot-unread-divider__line" />
      <span className="mbot-unread-divider__pill">NEW</span>
      <span className="mbot-unread-divider__line" />
    </div>
  );
}

function StreamMessageItem({
  msg, conversationId, normalizedThreadId, compact, isDedicatedPartner,
  onInspectProcess, unreadDividerMsgId, partners, threadByRootId, messagesByScope,
}: {
  msg: ChatMessageRecord;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  isDedicatedPartner: boolean;
  onInspectProcess: (message: ChatMessageRecord) => void;
  unreadDividerMsgId: string | null;
  partners: readonly RegisteredPartnerRecord[];
  threadByRootId: Map<string, TopicThreadRecord>;
  messagesByScope: Record<string, ChatMessageRecord[]>;
}) {
  const linkedThread = normalizedThreadId === null ? threadByRootId.get(msg.id) : undefined;
  const replyCount = linkedThread
    ? (messagesByScope[toScopeKey(conversationId, linkedThread.id)] ?? []).filter((m) => !isSuppressedPartnerMessage(m)).length
    : 0;

  return (
    <Fragment>
      {unreadDividerMsgId === msg.id ? <UnreadMessageDivider /> : null}
      <MessageBubble
        message={msg} conversationId={conversationId} threadId={normalizedThreadId}
        senderLabel={resolveSenderLabel(msg, partners)} linkedThread={linkedThread}
        linkedThreadReplyCount={replyCount} compact={compact}
        isDedicatedPartnerChat={isDedicatedPartner} onInspectProcess={onInspectProcess}
      />
    </Fragment>
  );
}

function ScopeStreamEntries({
  vm, conversationId, normalizedThreadId, compact, hasContent, emptyText, onInspectProcess, renderExtraFooter,
}: {
  vm: ScopeStreamViewModel;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  hasContent: boolean;
  emptyText: string;
  onInspectProcess: (message: ChatMessageRecord) => void;
  renderExtraFooter?: (conversationId: string) => ReactNode;
}) {
  return (
    <>
      {!hasContent ? <div className="mbot-chat-stream__empty">{emptyText}</div> : null}
      {vm.visibleMessages.map((msg) => (
        <StreamMessageItem
          key={msg.id} msg={msg} conversationId={conversationId} normalizedThreadId={normalizedThreadId}
          compact={compact} isDedicatedPartner={vm.isDedicatedPartner} onInspectProcess={onInspectProcess}
          unreadDividerMsgId={vm.unreadDividerMsgId} partners={vm.partners}
          threadByRootId={vm.threadByRootId} messagesByScope={vm.messagesByScope}
        />
      ))}
      {vm.scopeHandoffs.length > 0 ? <HandoffSubagentCluster handoffs={vm.scopeHandoffs} partnerNames={vm.partnerNames} /> : null}
      {vm.activeTurns.map((turn) => (
        <PartnerTurnTrajectory
          key={`${turn.partnerId}-${turn.turnId}`} turn={turn} conversationId={conversationId}
          threadId={normalizedThreadId} partnerName={getPartnerDisplayName(turn.partnerId, vm.partners)}
          tickets={vm.scopePermissions} compact={compact}
        />
      ))}
      {vm.fallbackPermissions.map((ticket) => (
        <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={getPartnerDisplayName(ticket.partnerId, vm.partners)} />
      ))}
      {renderExtraFooter ? renderExtraFooter(conversationId) : null}
    </>
  );
}

export function ScopeMessageStream(props: ScopeMessageStreamProps) {
  const { conversationId, threadId = null, compact = false, renderExtraFooter } = props;
  const normalizedThreadId = threadId ?? null;
  const vm = useScopeStreamModel(conversationId, normalizedThreadId);
  const [inspectedMsg, setInspectedMsg] = useState<ChatMessageRecord | null>(null);
  useEffect(() => {
    setInspectedMsg(null);
  }, [vm.scopeKey]);
  const firstMessageId = vm.visibleMessages[0]?.id ?? null;
  const { scrollRef, handleScroll, triggerLoadOlder } = useStreamPaginationScroll({
    scopeKey: vm.scopeKey, conversationId, normalizedThreadId,
    hasMoreOlder: vm.hasMoreOlder, loadingOlder: vm.loadingOlder, firstMessageId,
    deps: [vm.visibleMessages.length, vm.activeTurns, vm.fallbackPermissions.length, vm.scopeKey],
  });
  const hasContent =
    vm.visibleMessages.length > 0 || vm.activeTurns.length > 0 || vm.scopeHandoffs.length > 0 || vm.fallbackPermissions.length > 0;
  const emptyText = normalizedThreadId === null ? '暂无消息，在下方输入内容开始协作。' : '暂无话题回复，发送第一条回复开启讨论。';

  return (
    <div ref={scrollRef} onScroll={handleScroll} className={`mbot-chat-stream ${compact ? 'mbot-chat-stream--compact' : ''}`}>
      <div className="mbot-chat-stream__col">
        <StreamHistoryBanner
          loadingOlder={vm.loadingOlder} hasMoreOlder={vm.hasMoreOlder}
          hasMessages={vm.visibleMessages.length > 0} onLoadOlder={triggerLoadOlder}
        />
        <ScopeStreamEntries
          vm={vm} conversationId={conversationId} normalizedThreadId={normalizedThreadId}
          compact={compact} hasContent={hasContent} emptyText={emptyText}
          onInspectProcess={setInspectedMsg} renderExtraFooter={renderExtraFooter}
        />
      </div>
      <SessionProcessDrawer
        open={inspectedMsg !== null} message={inspectedMsg}
        partnerName={inspectedMsg ? resolveSenderLabel(inspectedMsg, vm.partners) : '伙伴'}
        onClose={() => setInspectedMsg(null)}
      />
    </div>
  );
}
