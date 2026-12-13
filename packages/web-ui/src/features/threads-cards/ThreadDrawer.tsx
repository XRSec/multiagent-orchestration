/**
 * Purpose: Resizable right-side Topic Thread Drawer adhering to Cindy Desktop chat threads unified-scroll geometry.
 * Context: Binds width to daemonStore.threadDrawerWidth (320..560px), handles Escape close, and scrolls root snapshot + divider + replies as one unit.
 * Exports/Usage: Export ThreadDrawer and ThreadDrawerProps from './ThreadDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./threadsCardsModel.ts.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { MessageSquareText, Send, X } from 'lucide-react';
import { Badge, Button, Textarea } from '../../components/ui/index.ts';
import {
  THREAD_DRAWER_WIDTH_MAX,
  THREAD_DRAWER_WIDTH_MIN,
  daemonStore,
  useDaemonStore,
} from '../../store/daemonStore.ts';
import { toScopeKey, type ChatMessageRecord, type TopicThreadRecord } from '../../types/index.ts';
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  shouldSubmitComposerOnEnter,
} from '../composer/mobileEnterPolicy.ts';
import {
  formatClockTime,
  resolvePartnerLabel,
  resolveSenderLabel,
} from './threadsCardsModel.ts';
import './threadsCards.css';

export interface ThreadDrawerProps {
  conversationId: string;
  threadId: string | null;
  embedded?: boolean;
  onClose?: () => void;
  renderTimeline?: (props: { conversationId: string; threadId: string }) => ReactNode;
  renderComposer?: (props: { conversationId: string; threadId: string }) => ReactNode;
}

function ThreadHeader({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <header className="mbot-thread-drawer__header">
      <div className="mbot-thread-drawer__title-group">
        <MessageSquareText size={15} aria-hidden="true" style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
        <h2 className="mbot-thread-drawer__title" title={title}>{title}</h2>
        <Badge tone="info" size="xs">话题</Badge>
      </div>
      <Button variant="ghost" size="sm" iconOnly aria-label="关闭话题抽屉" onClick={onClose}>
        <X size={15} />
      </Button>
    </header>
  );
}

function ThreadRootSnapshot({
  thread,
  rootMessage,
  rootSender,
}: {
  thread: TopicThreadRecord | undefined;
  rootMessage: ChatMessageRecord | undefined;
  rootSender: string | null;
}) {
  const fallbackText = thread ? '原消息暂未加载到主会话缓存' : '正在加载话题上下文…';
  return (
    <section className="mbot-thread-drawer__snapshot" aria-label="原消息完整内容">
      <div className="mbot-thread-drawer__snapshot-meta">
        <span className="mbot-thread-drawer__snapshot-sender">
          <Badge tone="outline" size="xs">原消息</Badge>
          {rootSender ? <span>{rootSender}</span> : null}
        </span>
        {rootMessage ? <span className="mbot-thread-drawer__time">{formatClockTime(rootMessage.createdAt)}</span> : null}
      </div>
      <div className="mbot-thread-drawer__snapshot-body chat-content-text">
        {rootMessage ? rootMessage.content : fallbackText}
      </div>
    </section>
  );
}

function ThreadReplyDivider({ replyCount }: { replyCount: number }) {
  return (
    <div className="mbot-thread-drawer__divider" role="separator" aria-label="话题回复分割线">
      <span className="mbot-thread-drawer__divider-label">{replyCount > 0 ? `${replyCount} 条回复` : '话题回复'}</span>
      <span className="mbot-thread-drawer__divider-line" aria-hidden="true" />
    </div>
  );
}

function FallbackThreadTimeline({ conversationId, threadId }: { conversationId: string; threadId: string }) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const list = useDaemonStore((s) => s.messagesByScope[scopeKey]) ?? [];
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const partners = useDaemonStore((s) => s.partners);
  const runningTurns = Object.values(activeTurns ?? {}).filter((t) => t.status === 'running');

  if (list.length === 0 && runningTurns.length === 0) {
    return <div className="mbot-thread-drawer__empty">暂无话题回复，请在下方发送消息开始讨论</div>;
  }

  return (
    <div className="mbot-thread-drawer__fallback-list">
      {list.map((msg) => (
        <div key={msg.id} className={`mbot-thread-drawer__msg${msg.senderKind === 'user' ? ' mbot-thread-drawer__msg--user' : ''}`}>
          <div className="mbot-thread-drawer__msg-head">
            <span className="mbot-thread-drawer__msg-sender">{resolveSenderLabel(msg.senderKind, msg.senderId, partners)}</span>
            <span className="mbot-thread-drawer__time">{formatClockTime(msg.createdAt)}</span>
          </div>
          <div className="mbot-thread-drawer__msg-body chat-content-text">{msg.content}</div>
        </div>
      ))}
      {runningTurns.map((turn) => (
        <div key={turn.turnId} className="mbot-thread-drawer__msg">
          <div className="mbot-thread-drawer__msg-head">
            <span className="mbot-thread-drawer__msg-sender">
              <span className="mbot-thinking-pulse" aria-hidden="true">●</span>
              <span>{resolvePartnerLabel(turn.partnerId, partners)}</span>
            </span>
            <Badge tone="thinking" size="xs">生成中</Badge>
          </div>
          <div className="mbot-thread-drawer__msg-body chat-content-text">{turn.textBuffer || '正在思考…'}</div>
        </div>
      ))}
    </div>
  );
}

function FallbackThreadComposer({ conversationId, threadId }: { conversationId: string; threadId: string }) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const draft = useDaemonStore((s) => s.draftsByScope[scopeKey]) ?? '';
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const composingRef = useRef(false);
  const isMobileTouch = isMobileTouchComposerRuntime();

  const handleSend = async (): Promise<void> => {
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setErrorMsg(null);
    try {
      await daemonStore.sendMessage({ conversationId, threadId, content });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '发送话题消息失败');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="mbot-thread-drawer__composer-box">
      <Textarea
        rows={2}
        placeholder="在当前话题内回复…"
        enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)}
        aria-label="话题回复输入框"
        value={draft}
        disabled={sending}
        onChange={(e) => daemonStore.setDraft(conversationId, threadId, e.target.value)}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onKeyDown={(e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
          if (shouldSubmitComposerOnEnter(e, composingRef.current)) { e.preventDefault(); void handleSend(); }
        }}
      />
      <div className="mbot-thread-drawer__composer-actions">
        <span className="mbot-thread-drawer__hint">{isMobileTouch ? '仅投递至当前话题' : '仅投递至当前话题 · Enter 发送'}</span>
        <Button size="xs" variant="cta" loading={sending} disabled={draft.trim().length === 0} onClick={() => void handleSend()}>
          <Send size={12} aria-hidden="true" /><span>发送</span>
        </Button>
      </div>
      {errorMsg ? <div className="mbot-thread-drawer__err">{errorMsg}</div> : null}
    </div>
  );
}

function useThreadDrawerResize(currentWidth: number) {
  const [resizing, setResizing] = useState(false);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setResizing(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (moveEvt: PointerEvent): void => daemonStore.setThreadDrawerWidth(startWidth + (startX - moveEvt.clientX));
    const onStop = (): void => {
      setResizing(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
  }, [currentWidth]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); daemonStore.setThreadDrawerWidth(currentWidth + 16); }
    if (event.key === 'ArrowRight') { event.preventDefault(); daemonStore.setThreadDrawerWidth(currentWidth - 16); }
  }, [currentWidth]);

  return { resizing, handlePointerDown, handleKeyDown };
}

function useThreadEscapeAndScroll(
  threadId: string | null,
  scopeKey: string,
  replyCount: number,
  activeTurnCount: number,
  enableEscape: boolean,
  onClose: () => void,
) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    if (!threadId || !enableEscape) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('.mbot-modal-scrim, .mbot-drawer-scrim')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [threadId, enableEscape, onClose]);

  useEffect(() => { stickRef.current = true; }, [scopeKey]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current && (replyCount > 0 || activeTurnCount > 0)) el.scrollTop = el.scrollHeight;
  }, [scopeKey, replyCount, activeTurnCount]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
  };
  return { scrollRef, handleScroll };
}

function ThreadDrawerResizer({
  drawerWidth,
  onPointerDown,
  onKeyDown,
}: {
  drawerWidth: number;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      className="mbot-thread-drawer__resizer"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="调整话题抽屉宽度"
      aria-valuemin={THREAD_DRAWER_WIDTH_MIN}
      aria-valuemax={THREAD_DRAWER_WIDTH_MAX}
      aria-valuenow={drawerWidth}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}

export function ThreadDrawer({
  conversationId,
  threadId,
  embedded = false,
  onClose,
  renderTimeline,
  renderComposer,
}: ThreadDrawerProps) {
  const drawerWidth = useDaemonStore((s) => s.threadDrawerWidth);
  const threads = useDaemonStore((s) => s.threadsByConv[conversationId]);
  const rootMessages = useDaemonStore((s) => s.messagesByScope[toScopeKey(conversationId, null)]);
  const scopeKey = toScopeKey(conversationId, threadId);
  const threadMessages = useDaemonStore((s) => (threadId ? s.messagesByScope[scopeKey] : undefined));
  const activeTurns = useDaemonStore((s) => (threadId ? s.activeTurnsByScope[scopeKey] : undefined));
  const partners = useDaemonStore((s) => s.partners);

  const handleClose = useCallback((): void => { daemonStore.closeThread(); onClose?.(); }, [onClose]);
  const resize = useThreadDrawerResize(drawerWidth);
  const replyCount = threadMessages?.length ?? 0;
  const behavior = useThreadEscapeAndScroll(threadId, scopeKey, replyCount, Object.keys(activeTurns ?? {}).length, !embedded, handleClose);

  if (!threadId) return null;
  const thread = (threads ?? []).find((t) => t.id === threadId);
  const rootMessage = thread ? (rootMessages ?? []).find((m) => m.id === thread.threadRootId) : undefined;
  const rootSender = rootMessage ? resolveSenderLabel(rootMessage.senderKind, rootMessage.senderId, partners) : null;

  return (
    <aside
      className={`mbot-thread-drawer${embedded ? ' mbot-thread-drawer--embedded' : ''}`}
      style={embedded ? undefined : { width: `${drawerWidth}px` }}
      data-resizing={!embedded && resize.resizing ? true : undefined}
      aria-label={thread?.title ?? '话题抽屉'}
    >
      {!embedded ? <ThreadDrawerResizer drawerWidth={drawerWidth} onPointerDown={resize.handlePointerDown} onKeyDown={resize.handleKeyDown} /> : null}
      <ThreadHeader title={thread?.title ?? '话题讨论'} onClose={handleClose} />
      <div ref={behavior.scrollRef} onScroll={behavior.handleScroll} className="mbot-thread-drawer__scroll" data-thread-scope={scopeKey}>
        <ThreadRootSnapshot thread={thread} rootMessage={rootMessage} rootSender={rootSender} />
        <ThreadReplyDivider replyCount={replyCount} />
        <div className="mbot-thread-drawer__replies">
          {renderTimeline ? renderTimeline({ conversationId, threadId }) : <FallbackThreadTimeline conversationId={conversationId} threadId={threadId} />}
        </div>
      </div>
      <div className="mbot-thread-drawer__composer">
        {renderComposer ? renderComposer({ conversationId, threadId }) : <FallbackThreadComposer conversationId={conversationId} threadId={threadId} />}
      </div>
    </aside>
  );
}
