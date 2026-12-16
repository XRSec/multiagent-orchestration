/**
 * Purpose: Floating Cmd+F / Ctrl+F in-conversation search bar for virtualized ScopeMessageStream.
 * Context: Enables instant keyword lookup, prev/next virtual-scroll navigation, and CSS Custom Highlight text marking in Tauri WKWebView and browsers.
 * Exports/Usage: Export ChatSearchBar and ChatSearchBarProps from './ChatSearchBar.tsx'.
 * Prerequisites: React 19, lucide-react, ./chatSearchModel.ts, ./chatVirtualRows.ts, ./chatSearch.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp, History, Search, X } from 'lucide-react';
import type { ChatMessageRecord } from '../../types/index.ts';
import { findVirtualRowIndexByMessageId, type ChatVirtualRow } from './chatVirtualRows.ts';
import {
  applyDomSearchHighlights,
  clearDomSearchHighlights,
  findConversationSearchMatches,
  shouldInterceptChatFindShortcut,
  stepSearchMatchIndex,
} from './chatSearchModel.ts';
import './chatSearch.css';

export interface ChatSearchBarProps {
  readonly scopeKey: string;
  readonly messages: readonly ChatMessageRecord[];
  readonly virtualRows: readonly ChatVirtualRow[];
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly virtualRangeKey: string;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly scrollToIndex: (index: number, align?: 'start' | 'center' | 'end') => void;
  readonly pauseStickToBottom: () => void;
  readonly onActiveMatchChange: (messageId: string | null) => void;
}

function scrollMessageIntoView(container: HTMLDivElement | null, msgId: string): void {
  if (!container) return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(msgId) : msgId;
  const target = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function useGlobalFindShortcut(
  open: boolean,
  setOpen: (next: boolean) => void,
  inputRef: RefObject<HTMLInputElement | null>,
): void {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (!shouldInterceptChatFindShortcut(event)) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen, inputRef]);
}

function formatMatchCountLabel(query: string, activeIdx: number, matchCount: number): string {
  if (!query.trim()) return '';
  if (matchCount === 0) return '无匹配';
  const displayIdx = activeIdx >= 0 ? activeIdx + 1 : 1;
  return `${displayIdx} / ${matchCount}`;
}

export function ChatSearchBar(props: ChatSearchBarProps) {
  const { scopeKey, messages, virtualRows, scrollRef, virtualRangeKey, scrollToIndex, pauseStickToBottom, onActiveMatchChange } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useGlobalFindShortcut(open, setOpen, inputRef);

  const summary = useMemo(() => (open ? findConversationSearchMatches(messages, query) : { query: '', matches: [], totalOccurrences: 0 }), [open, messages, query]);
  const totalMatches = summary.matches.length;
  const safeIdx = totalMatches > 0 ? Math.min(Math.max(activeIdx, 0), totalMatches - 1) : -1;
  const activeMessageId = safeIdx >= 0 ? (summary.matches[safeIdx]?.messageId ?? null) : null;

  useEffect(() => { setOpen(false); setQuery(''); setActiveIdx(0); }, [scopeKey]);
  useEffect(() => { if (open) { inputRef.current?.focus(); inputRef.current?.select(); } }, [open]);
  useEffect(() => { onActiveMatchChange(open ? activeMessageId : null); }, [open, activeMessageId, onActiveMatchChange]);

  const jumpToMatch = useCallback((msgId: string) => {
    pauseStickToBottom();
    const rowIdx = findVirtualRowIndexByMessageId(virtualRows, msgId);
    if (rowIdx >= 0) scrollToIndex(rowIdx, 'center');
    window.requestAnimationFrame(() => scrollMessageIntoView(scrollRef.current, msgId));
  }, [pauseStickToBottom, virtualRows, scrollToIndex, scrollRef]);

  useEffect(() => {
    if (!open || !activeMessageId) return;
    jumpToMatch(activeMessageId);
  }, [open, activeMessageId, jumpToMatch]);

  useEffect(() => {
    if (!open || !summary.query) { clearDomSearchHighlights(); return; }
    const raf = window.requestAnimationFrame(() => applyDomSearchHighlights(scrollRef.current, summary.query, activeMessageId));
    return () => window.cancelAnimationFrame(raf);
  }, [open, summary.query, activeMessageId, virtualRangeKey, scrollRef]);

  useEffect(() => () => clearDomSearchHighlights(), []);

  if (!open) return null;

  const step = (delta: 1 | -1) => {
    const nextIdx = stepSearchMatchIndex(safeIdx, totalMatches, delta);
    if (nextIdx < 0) return;
    setActiveIdx(nextIdx);
    const nextId = summary.matches[nextIdx]?.messageId;
    if (nextId) jumpToMatch(nextId);
  };

  const closeBar = () => { setOpen(false); clearDomSearchHighlights(); };
  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); closeBar(); return; }
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  };

  const countLabel = formatMatchCountLabel(query, safeIdx, totalMatches);
  return (
    <div className="mbot-chat-search-bar" role="search" aria-label="会话内搜索" data-testid="chat-search-bar">
      <Search size={13} className="mbot-chat-search-bar__icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="mbot-chat-search-bar__input"
        value={query}
        placeholder="搜索当前会话内容…"
        aria-label="搜索当前会话内容"
        data-testid="chat-search-input"
        onChange={(e) => { setQuery(e.target.value); setActiveIdx(0); }}
        onKeyDown={handleInputKeyDown}
      />
      {countLabel ? (
        <span className={`mbot-chat-search-bar__count${totalMatches === 0 ? ' mbot-chat-search-bar__count--empty' : ''}`} data-testid="chat-search-count">
          {countLabel}
        </span>
      ) : null}
      <span className="mbot-chat-search-bar__divider" aria-hidden="true" />
      <button type="button" className="mbot-chat-search-bar__btn" disabled={totalMatches === 0} title="上一条匹配 (Shift+Enter)" aria-label="上一条匹配" onClick={() => step(-1)}>
        <ChevronUp size={14} />
      </button>
      <button type="button" className="mbot-chat-search-bar__btn" disabled={totalMatches === 0} title="下一条匹配 (Enter)" aria-label="下一条匹配" onClick={() => step(1)}>
        <ChevronDown size={14} />
      </button>
      {props.hasMoreOlder ? (
        <button type="button" className="mbot-chat-search-bar__btn" disabled={props.loadingOlder} title="加载更早消息以扩大搜索范围" onClick={props.onLoadOlder}>
          <History size={12} />
          <span>{props.loadingOlder ? '加载中' : '更早'}</span>
        </button>
      ) : null}
      <button type="button" className="mbot-chat-search-bar__btn" title="关闭搜索 (Esc)" aria-label="关闭搜索" onClick={closeBar}>
        <X size={14} />
      </button>
    </div>
  );
}
