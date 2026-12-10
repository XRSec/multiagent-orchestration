/**
 * Purpose: Right Sidebar "侧边追问" (`/btw`) tab rendering ephemeral Q&A cards, Copy / Fill-to-Composer actions, and bottom input.
 * Context: Mounted keep-alive inside WorkspaceHubPane; reads ephemeral sessionStorage state from btwStore without polluting main chat.
 * Exports/Usage: Export RightSidebarBtwTab and RightSidebarBtwTabProps from './RightSidebarBtwTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../chat/MarkdownContent.tsx, ./btwStore.ts.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  Check,
  Copy,
  CornerDownLeft,
  Loader2,
  MessageCircleQuestion,
  Trash2,
  X,
} from 'lucide-react';
import { Badge, Button, showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { toScopeKey, type SideQuestionResult } from '../../types/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { formatSideQuestionWithQuote } from '../chat/selectionQuoteModel.ts';
import {
  clearSideQuestionQuote,
  clearSideQuestions,
  dismissBtwError,
  submitSideQuestion,
  useBtwStore,
  EMPTY_BTW_CONVERSATION_STATE,
} from './btwStore.ts';
import './rightSidebarBtw.css';

export interface RightSidebarBtwTabProps {
  readonly active: boolean;
  readonly conversationId: string | null;
  readonly baseUrl: string;
}

function formatBtwDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0ms';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function copyBtwAnswer(answer: string, onDone: () => void): void {
  if (!answer) return;
  void copyTextToClipboard(answer).then((ok) => {
    if (!ok) return;
    onDone();
    showToast({ kind: 'success', title: '已复制追问回答' });
  });
}

function fillAnswerIntoMainComposer(conversationId: string, answer: string): void {
  const trimmed = answer.trim();
  if (!trimmed) return;
  const st = daemonStore.getState();
  const threadId = st.activeThreadId;
  const scopeKey = toScopeKey(conversationId, threadId);
  const existingDraft = st.draftsByScope[scopeKey] ?? '';
  const nextDraft = existingDraft.trim().length > 0 ? `${existingDraft.trimEnd()}\n\n${trimmed}` : trimmed;
  daemonStore.setDraft(conversationId, threadId, nextDraft);
  showToast({ kind: 'success', title: '已填入主输入框' });
}

function BtwCardFooter({
  item,
  copied,
  onCopy,
  onFill,
}: {
  readonly item: SideQuestionResult;
  readonly copied: boolean;
  readonly onCopy: () => void;
  readonly onFill: () => void;
}) {
  return (
    <div className="mbot-btw-card__footer">
      <div className="mbot-btw-card__meta">
        {item.model ? <Badge tone="outline" size="xs" mono>{item.model}</Badge> : null}
        <span className="mbot-btw-card__duration">{formatBtwDurationMs(item.durationMs)}</span>
      </div>
      <div className="mbot-btw-card__actions">
        <button type="button" className={`mbot-btw-action-btn${copied ? ' mbot-btw-action-btn--done' : ''}`} onClick={onCopy} data-testid={`btw-copy-${item.id}`}>
          {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
        <button type="button" className="mbot-btw-action-btn" onClick={onFill} data-testid={`btw-fill-${item.id}`}>
          <CornerDownLeft size={11} aria-hidden="true" />
          <span>填入主输入框</span>
        </button>
      </div>
    </div>
  );
}

function BtwQuestionCard({ item, conversationId }: { readonly item: SideQuestionResult; readonly conversationId: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    copyBtwAnswer(item.answer, () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <article className="mbot-btw-card" data-testid={`btw-card-${item.id}`}>
      <div className="mbot-btw-card__question">{item.question}</div>
      <div className="mbot-btw-card__answer"><MarkdownContent content={item.answer} /></div>
      <BtwCardFooter
        item={item}
        copied={copied}
        onCopy={handleCopy}
        onFill={() => fillAnswerIntoMainComposer(conversationId, item.answer)}
      />
    </article>
  );
}

function BtwEmptyNotice() {
  return (
    <div className="mbot-btw-empty" data-testid="btw-empty-notice">
      <MessageCircleQuestion size={20} aria-hidden="true" />
      <div className="mbot-btw-empty__title">随时顺便问一句</div>
      <div className="mbot-btw-empty__desc">
        只读零工具侧边追问，不进入主对话历史，也不会中断当前运行中的伙伴。
      </div>
    </div>
  );
}

function BtwPendingCard({ question }: { readonly question: string }) {
  return (
    <div className="mbot-btw-pending" data-testid="btw-pending-card">
      <div className="mbot-btw-card__question">{question}</div>
      <div className="mbot-btw-pending__status">
        <Loader2 size={13} className="mbot-subagent-pane__refresh-spin" aria-hidden="true" />
        <span>正在思考侧边追问…</span>
      </div>
    </div>
  );
}

function BtwStagedQuoteBanner({ quote, onClear }: { readonly quote: string; readonly onClear: () => void }) {
  return (
    <div className="mbot-btw-staged-quote" data-testid="btw-staged-quote">
      <div className="mbot-btw-staged-quote__text" title={quote}>{quote}</div>
      <button
        type="button"
        className="mbot-btw-staged-quote__close"
        aria-label="移除选中引用"
        data-testid="btw-staged-quote-clear"
        onClick={onClear}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function useBtwQuoteAutoFocus(active: boolean, pendingQuote: string | null) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastFocusedQuoteRef = useRef<string | null>(null);

  useEffect(() => {
    if (!pendingQuote) {
      lastFocusedQuoteRef.current = null;
      return;
    }
    if (active && lastFocusedQuoteRef.current !== pendingQuote) {
      lastFocusedQuoteRef.current = pendingQuote;
      inputRef.current?.focus();
    }
  }, [active, pendingQuote]);

  return inputRef;
}

interface BtwBottomInputProps {
  readonly active: boolean;
  readonly loading: boolean;
  readonly pendingQuote: string | null;
  readonly onClearQuote: () => void;
  readonly onSubmit: (text: string) => void;
}

function isBtwEnterSubmit(event: KeyboardEvent<HTMLTextAreaElement>, composing: boolean): boolean {
  if (event.nativeEvent.isComposing || composing || event.keyCode === 229) return false;
  return event.key === 'Enter' && !event.shiftKey;
}

function BtwBottomInput({ active, loading, pendingQuote, onClearQuote, onSubmit }: BtwBottomInputProps) {
  const [draft, setDraft] = useState('');
  const composingRef = useRef(false);
  const inputRef = useBtwQuoteAutoFocus(active, pendingQuote);
  const canSubmit = draft.trim().length > 0 && !loading;
  const placeholder = pendingQuote ? '针对选中内容追问（不进入主对话历史）…' : '顺便问一句（不进入主对话历史）…';

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || loading) return;
    setDraft('');
    if (pendingQuote) onClearQuote();
    onSubmit(formatSideQuestionWithQuote(pendingQuote ?? '', trimmed));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!isBtwEnterSubmit(event, composingRef.current)) return;
    event.preventDefault();
    submit();
  };

  return (
    <div className="mbot-btw-composer">
      {pendingQuote ? <BtwStagedQuoteBanner quote={pendingQuote} onClear={onClearQuote} /> : null}
      <div className="mbot-btw-composer__box">
        <textarea
          ref={inputRef} className="mbot-btw-composer__input" rows={1} value={draft} placeholder={placeholder}
          aria-label="侧边追问输入框" data-testid="btw-input"
          onChange={(e) => setDraft(e.target.value)} onKeyDown={handleKeyDown}
          onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }}
        />
        <button type="button" className="mbot-btw-composer__send" disabled={!canSubmit} aria-label="发送侧边追问" data-testid="btw-send-btn" onClick={submit}>
          <ArrowUp size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function BtwHeader({
  disabled,
  onClear,
}: {
  readonly disabled: boolean;
  readonly onClear: () => void;
}) {
  return (
    <div className="mbot-btw-header">
      <span className="mbot-btw-header__title">
        <MessageCircleQuestion size={13} aria-hidden="true" />
        <span>侧边追问</span>
      </span>
      <Button variant="ghost" size="xs" disabled={disabled} onClick={onClear} aria-label="清空侧边追问记录" data-testid="btw-clear-btn">
        <Trash2 size={11} aria-hidden="true" />
        <span>清空</span>
      </Button>
    </div>
  );
}

function BtwErrorBanner({ error, onDismiss }: { readonly error: string; readonly onDismiss: () => void }) {
  return (
    <div className="mbot-btw-error" role="alert" data-testid="btw-error-banner">
      <span>{error}</span>
      <button type="button" className="mbot-btw-error__close" aria-label="关闭错误提示" onClick={onDismiss}>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function BtwConversationPanel({
  active,
  conversationId,
  baseUrl,
}: {
  readonly active: boolean;
  readonly conversationId: string;
  readonly baseUrl: string;
}) {
  const btwState = useBtwStore();
  const convState = btwState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const isEmpty = convState.items.length === 0 && !convState.loading;

  useEffect(() => {
    if (active && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [active, convState.items.length, convState.loading]);

  return (
    <div className="mbot-btw-panel">
      <BtwHeader disabled={isEmpty} onClear={() => clearSideQuestions(conversationId)} />
      <div ref={feedRef} className="mbot-btw-feed" data-testid="btw-feed">
        {isEmpty ? <BtwEmptyNotice /> : null}
        {convState.items.map((item) => <BtwQuestionCard key={item.id} item={item} conversationId={conversationId} />)}
        {convState.loading && convState.pendingQuestion ? <BtwPendingCard question={convState.pendingQuestion} /> : null}
      </div>
      {convState.error ? <BtwErrorBanner error={convState.error} onDismiss={() => dismissBtwError(conversationId)} /> : null}
      <BtwBottomInput
        active={active}
        loading={convState.loading}
        pendingQuote={convState.pendingQuote ?? null}
        onClearQuote={() => clearSideQuestionQuote(conversationId)}
        onSubmit={(text) => { void submitSideQuestion(conversationId, text, { baseUrl }); }}
      />
    </div>
  );
}

export function RightSidebarBtwTab({ active, conversationId, baseUrl }: RightSidebarBtwTabProps) {
  return (
    <div className="mbot-rs-tabpanel" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-btw">
      {!conversationId ? (
        <div className="mbot-hub-empty">请先选择一个对话以开始侧边追问</div>
      ) : (
        <BtwConversationPanel active={active} conversationId={conversationId} baseUrl={baseUrl} />
      )}
    </div>
  );
}
