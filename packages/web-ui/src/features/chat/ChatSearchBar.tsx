/**
 * Purpose: Floating Cmd+F / Ctrl+F full-history in-conversation search bar for virtualized ScopeMessageStream.
 * Context: Supports Chinese and literal text, full-history count & pagination jumps, Enter/Shift+Enter nav, and Escape close.
 * Exports/Usage: Export ChatSearchBar and ChatSearchBarProps from './ChatSearchBar.tsx'.
 * Prerequisites: React 19, lucide-react, ./useChatScopeSearch.ts, ./chatVirtualRows.ts, ./chatSearch.css.
 */
import type { KeyboardEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, History, Loader2, Search, X } from 'lucide-react';
import type { ChatMessageRecord } from '../../types/index.ts';
import type { ChatVirtualRow } from './chatVirtualRows.ts';
import { useChatScopeSearch } from './useChatScopeSearch.ts';
import './chatSearch.css';

export interface ChatSearchBarProps {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly scopeKey: string;
  readonly compact?: boolean;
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

function formatSearchStatusLabel(opts: {
  query: string;
  safeIdx: number;
  totalMatches: number;
  searchingRemote: boolean;
  errorMessage: string | null;
  noMatchText: string;
  searchingText: string;
  errorText: string;
}): { label: string; isEmptyOrError: boolean } {
  if (opts.errorMessage) return { label: opts.errorText, isEmptyOrError: true };
  if (!opts.query.trim()) return { label: '', isEmptyOrError: false };
  if (opts.totalMatches === 0) {
    return opts.searchingRemote
      ? { label: opts.searchingText, isEmptyOrError: false }
      : { label: opts.noMatchText, isEmptyOrError: true };
  }
  const displayIdx = opts.safeIdx >= 0 ? opts.safeIdx + 1 : 1;
  return { label: `${displayIdx} / ${opts.totalMatches}`, isEmptyOrError: false };
}

function ChatSearchNavButtons(props: {
  totalMatches: number;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  onStep: (delta: 1 | -1) => void;
  onLoadOlder: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      <span className="mbot-chat-search-bar__divider" aria-hidden="true" />
      <button
        type="button" className="mbot-chat-search-bar__btn" disabled={props.totalMatches === 0}
        title={t('search.prevTitle')} aria-label={t('search.prevAria')} data-testid="chat-search-prev"
        onClick={() => props.onStep(-1)}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button" className="mbot-chat-search-bar__btn" disabled={props.totalMatches === 0}
        title={t('search.nextTitle')} aria-label={t('search.nextAria')} data-testid="chat-search-next"
        onClick={() => props.onStep(1)}
      >
        <ChevronDown size={14} />
      </button>
      {props.hasMoreOlder ? (
        <button
          type="button" className="mbot-chat-search-bar__btn" disabled={props.loadingOlder}
          title={t('search.loadOlderTitle')} onClick={props.onLoadOlder}
        >
          <History size={12} />
          <span>{props.loadingOlder ? t('search.loadingShort') : t('search.olderShort')}</span>
        </button>
      ) : null}
      <button
        type="button" className="mbot-chat-search-bar__btn"
        title={t('search.closeTitle')} aria-label={t('search.closeAria')} data-testid="chat-search-close"
        onClick={props.onClose}
      >
        <X size={14} />
      </button>
    </>
  );
}

export function ChatSearchBar(props: ChatSearchBarProps) {
  const { t } = useTranslation('chat');
  const ctrl = useChatScopeSearch({
    conversationId: props.conversationId, threadId: props.threadId, scopeKey: props.scopeKey,
    messages: props.messages, virtualRows: props.virtualRows, scrollRef: props.scrollRef,
    virtualRangeKey: props.virtualRangeKey, hasMoreOlder: props.hasMoreOlder,
    scrollToIndex: props.scrollToIndex, pauseStickToBottom: props.pauseStickToBottom,
    onActiveMatchChange: props.onActiveMatchChange,
  });
  if (!ctrl.open) return null;

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ctrl.closeBar(); return; }
    if (e.key === 'Enter' && e.target === ctrl.inputRef.current) { e.preventDefault(); ctrl.step(e.shiftKey ? -1 : 1); }
  };

  const status = formatSearchStatusLabel({
    query: ctrl.query, safeIdx: ctrl.safeIdx, totalMatches: ctrl.totalMatches,
    searchingRemote: ctrl.searchingRemote, errorMessage: ctrl.errorMessage,
    noMatchText: t('search.noMatch'), searchingText: t('search.searchingShort'), errorText: t('search.errorShort'),
  });
  const busy = ctrl.searchingRemote || ctrl.jumpingHistory;
  const barClass = props.compact ? 'mbot-chat-search-bar mbot-chat-search-bar--compact' : 'mbot-chat-search-bar';

  return (
    <div className={barClass} role="search" aria-label={t('search.barAria')} data-testid="chat-search-bar" onKeyDown={handleKeyDown}>
      {busy ? <Loader2 size={13} className="mbot-chat-search-bar__icon mbot-chat-search-bar__spinner" aria-hidden="true" /> : <Search size={13} className="mbot-chat-search-bar__icon" aria-hidden="true" />}
      <input
        ref={ctrl.inputRef} type="text" className="mbot-chat-search-bar__input" value={ctrl.query}
        placeholder={t('search.inputPlaceholder')} aria-label={t('search.inputAria')} data-testid="chat-search-input"
        onChange={(e) => ctrl.handleQueryChange(e.target.value)}
      />
      {status.label ? (
        <span className={`mbot-chat-search-bar__count${status.isEmptyOrError ? ' mbot-chat-search-bar__count--empty' : ''}`} data-testid="chat-search-count" title={ctrl.errorMessage ?? undefined}>
          {status.label}
        </span>
      ) : null}
      <ChatSearchNavButtons totalMatches={ctrl.totalMatches} hasMoreOlder={props.hasMoreOlder} loadingOlder={props.loadingOlder} onStep={ctrl.step} onLoadOlder={props.onLoadOlder} onClose={ctrl.closeBar} />
    </div>
  );
}
