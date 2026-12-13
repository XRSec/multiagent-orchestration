/**
 * Purpose: Embedded Topic Thread tab body for the unified Right Sidebar, hosting ThreadDrawer or existing thread picker.
 * Context: Replaces standalone ChatWorkspace ThreadDrawer column; auto-switches between active thread view and thread list.
 * Exports/Usage: Export RightSidebarThreadTab and RightSidebarThreadTabProps from './RightSidebarThreadTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../chat/ScopeMessageStream.tsx, ../composer/ComposerBar.tsx, ../threads-cards/ThreadDrawer.tsx.
 */
import { MessagesSquare, Plus } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey, type ChatMessageRecord, type TopicThreadRecord } from '../../types/index.ts';
import { ScopeMessageStream } from '../chat/ScopeMessageStream.tsx';
import { ComposerBar } from '../composer/ComposerBar.tsx';
import { ThreadDrawer } from '../threads-cards/ThreadDrawer.tsx';

export interface RightSidebarThreadTabProps {
  conversationId: string | null;
}

const EMPTY_THREADS: readonly TopicThreadRecord[] = [];
const EMPTY_MESSAGES: readonly ChatMessageRecord[] = [];

function formatThreadTime(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
}

function deriveThreadTitle(content: string): string {
  const line = (content.trim().split('\n')[0] ?? '').replace(/^[#>*`\s]+/, '').trim();
  if (!line) return '协作子话题';
  return line.length <= 36 ? line : `${line.slice(0, 35)}…`;
}

function ThreadListHeader({
  conversationId,
  count,
  latestMessage,
}: {
  conversationId: string;
  count: number;
  latestMessage: ChatMessageRecord | undefined;
}) {
  return (
    <div className="mbot-rs-thread-list-head">
      <span className="mbot-rs-thread-list-head__title">
        <MessagesSquare size={13} aria-hidden="true" />
        <span>话题讨论 ({count})</span>
      </span>
      {latestMessage ? (
        <button
          type="button"
          className="mbot-rs-thread-new-btn"
          onClick={() => void daemonStore.startOrOpenThread({
            conversationId,
            threadRootId: latestMessage.id,
            title: deriveThreadTitle(latestMessage.content),
          })}
        >
          <Plus size={12} aria-hidden="true" />
          <span>从最新消息开启</span>
        </button>
      ) : null}
    </div>
  );
}

function ThreadSelectorList({
  conversationId,
  threads,
  latestMessage,
}: {
  conversationId: string;
  threads: readonly TopicThreadRecord[];
  latestMessage: ChatMessageRecord | undefined;
}) {
  const sorted = [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return (
    <div className="mbot-rs-thread-list-wrap" data-testid="right-sidebar-thread-list">
      <ThreadListHeader conversationId={conversationId} count={sorted.length} latestMessage={latestMessage} />
      {sorted.length === 0 ? (
        <div className="mbot-hub-empty">
          当前会话暂无子话题，悬停任意消息点击「开启话题」或使用右上角按钮创建。
        </div>
      ) : (
        <div className="mbot-rs-thread-list">
          {sorted.map((thread) => (
            <button
              key={thread.id}
              type="button"
              className="mbot-rs-thread-item"
              onClick={() => void daemonStore.openThread(conversationId, thread.id)}
            >
              <span className="mbot-rs-thread-item__title">{thread.title}</span>
              <span className="mbot-rs-thread-item__time">{formatThreadTime(thread.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function RightSidebarThreadTab({ conversationId }: RightSidebarThreadTabProps) {
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const threads = useDaemonStore((s) => (conversationId ? (s.threadsByConv[conversationId] ?? EMPTY_THREADS) : EMPTY_THREADS));
  const rootMessages = useDaemonStore((s) =>
    conversationId ? (s.messagesByScope[toScopeKey(conversationId, null)] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );

  if (!conversationId) {
    return <div className="mbot-hub-empty">请先选择一个对话</div>;
  }

  if (activeThreadId) {
    return (
      <ThreadDrawer
        embedded
        conversationId={conversationId}
        threadId={activeThreadId}
        renderTimeline={({ conversationId: cid, threadId: tid }) => (
          <ScopeMessageStream key={`${cid}::${tid}`} conversationId={cid} threadId={tid} compact />
        )}
        renderComposer={({ conversationId: cid, threadId: tid }) => (
          <ComposerBar conversationId={cid} threadId={tid} compact />
        )}
      />
    );
  }

  return (
    <ThreadSelectorList
      conversationId={conversationId}
      threads={threads}
      latestMessage={rootMessages[rootMessages.length - 1]}
    />
  );
}
