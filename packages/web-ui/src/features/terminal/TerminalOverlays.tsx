/**
 * Purpose: Terminal search bar, xterm text selection agent-synergy bar, and solid-surface exited/error overlays.
 * Context: Subcomponent of RightSidebarTerminalTab; uses solid token surfaces with zero GPU-stalling filter rules.
 * Exports/Usage: Export TerminalSearchBar, TerminalSelectionBar, and TerminalStatusOverlay from './TerminalOverlays.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/terminal.ts.
 */
import { ArrowDown, ArrowUp, MessageCircleQuestion, MessageSquarePlus, RotateCw, X } from 'lucide-react';
import type { TerminalTabRecord } from '../../types/terminal.ts';

export function TerminalSearchBar({
  query,
  onQueryChange,
  onFindPrev,
  onFindNext,
  onClose,
}: {
  query: string;
  onQueryChange: (val: string) => void;
  onFindPrev: () => void;
  onFindNext: () => void;
  onClose: () => void;
}) {
  return (
    <div className="mbot-term-searchbar" data-testid="terminal-search-bar">
      <input
        type="search"
        className="mbot-term-searchbar__input"
        placeholder="搜索终端输出…"
        aria-label="搜索终端输出"
        value={query}
        autoFocus
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) onFindPrev(); else onFindNext(); }
          if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        }}
      />
      <button type="button" className="mbot-term-icon-btn" aria-label="上一个匹配" onClick={onFindPrev}><ArrowUp size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-icon-btn" aria-label="下一个匹配" onClick={onFindNext}><ArrowDown size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-icon-btn" aria-label="关闭搜索" onClick={onClose}><X size={13} aria-hidden="true" /></button>
    </div>
  );
}

export function TerminalSelectionBar({
  selectionText,
  onSendToComposer,
  onSendToBtw,
  onClearSelection,
}: {
  selectionText: string;
  onSendToComposer: () => void;
  onSendToBtw: () => void;
  onClearSelection: () => void;
}) {
  if (!selectionText.trim()) return null;
  const lineCount = selectionText.split(/\r?\n/).length;
  return (
    <div className="mbot-term-selection-bar" role="toolbar" aria-label="终端选中内容操作" data-testid="terminal-selection-bar" onMouseDown={(e) => e.preventDefault()}>
      <span className="mbot-term-selection-bar__text">已选中 {lineCount} 行 ({selectionText.length} 字符)</span>
      <div className="mbot-term-selection-bar__btns">
        <button type="button" className="mbot-term-pill-btn mbot-term-pill-btn--primary" data-testid="terminal-send-to-composer-btn" onClick={onSendToComposer}>
          <MessageSquarePlus size={12} aria-hidden="true" />
          <span>发送至输入框</span>
        </button>
        <button type="button" className="mbot-term-pill-btn" data-testid="terminal-send-to-btw-btn" onClick={onSendToBtw}>
          <MessageCircleQuestion size={12} aria-hidden="true" />
          <span>侧边追问 (/btw)</span>
        </button>
        <button type="button" className="mbot-term-icon-btn" aria-label="清除选中" onClick={onClearSelection}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function formatOverlayStatusMessage(record: TerminalTabRecord, isExited: boolean): string {
  if (!isExited) return record.errorMessage || '终端 WebSocket 连接异常';
  const code = record.session.exitCode ?? 0;
  const sig = record.session.exitSignal !== null ? `, signal=${record.session.exitSignal}` : '';
  return `进程已退出（code=${code}${sig}）`;
}

export function TerminalStatusOverlay({
  record,
  onRestart,
  onClose,
}: {
  record: TerminalTabRecord | null;
  onRestart: () => void;
  onClose: () => void;
}) {
  if (!record) return null;
  const isExited = record.session.status === 'exited';
  const hasError = record.connectionState === 'error' || Boolean(record.errorMessage);
  if (!isExited && !hasError) return null;
  const message = formatOverlayStatusMessage(record, isExited);

  return (
    <div className={`mbot-term-overlay${hasError && !isExited ? ' mbot-term-overlay--error' : ''}`} data-testid="terminal-status-overlay">
      <span>{message}</span>
      <div className="mbot-term-selection-bar__btns">
        <button type="button" className="mbot-term-pill-btn mbot-term-pill-btn--primary" data-testid="terminal-overlay-restart-btn" onClick={onRestart}>
          <RotateCw size={12} aria-hidden="true" />
          <span>重启终端</span>
        </button>
        <button type="button" className="mbot-term-pill-btn" data-testid="terminal-overlay-close-btn" onClick={onClose}>
          <span>关闭</span>
        </button>
      </div>
    </div>
  );
}
