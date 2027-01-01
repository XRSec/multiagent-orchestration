/**
 * Purpose: Syntax-highlighted code/source viewer with line numbers, word wrap, target-line reveal, and search highlighting.
 * Context: Used by FileViewerRenderers for code, source toggles, and formatted/raw JSON views.
 * Exports/Usage: Export FileViewerCodeView.
 * Prerequisites: React 19, ../chat/markdownParser.ts, and ../chat/trajectory.css token classes.
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { Quote, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { tokenizeCodeLine, type CodeToken } from '../chat/markdownParser.ts';
import { addQuote } from '../composer/composerQuoteStore.ts';
import {
  buildFileLineQuote,
  formatQuoteLocationLabel,
  type FileLineQuote,
} from './fileViewerLineQuote.ts';
import { getFileViewerState } from './fileViewerStore.ts';

export interface FileViewerCodeViewProps {
  content: string;
  language: string;
  initialLine: number | null;
  lineNumbers: boolean;
  wordWrap: boolean;
  searchQuery: string;
  activeMatchLine: number | null;
  matchLines: readonly number[];
  filePath?: string;
  onQuoteLines?: (quote: FileLineQuote) => void;
}

const TOKEN_CLASS_MAP: Record<CodeToken['kind'], string> = {
  keyword: 'mbot-tok-keyword',
  string: 'mbot-tok-string',
  number: 'mbot-tok-number',
  comment: 'mbot-tok-comment',
  operator: 'mbot-tok-operator',
  plain: '',
};

export const MAX_HIGHLIGHTED_LINES = 1200;

function renderHighlightedSegment(text: string, queryLower: string, keyPrefix: string): ReactNode {
  if (!queryLower) return text;
  const textLower = text.toLowerCase();
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let idx = textLower.indexOf(queryLower, cursor);
  while (idx >= 0) {
    if (idx > cursor) nodes.push(text.slice(cursor, idx));
    const end = idx + queryLower.length;
    nodes.push(
      <mark key={`${keyPrefix}-${idx}`} className="mbot-fv-search-mark">
        {text.slice(idx, end)}
      </mark>,
    );
    cursor = end;
    idx = textLower.indexOf(queryLower, cursor);
  }
  if (nodes.length === 0) return text;
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function renderCodeLineContent(
  line: string,
  language: string,
  tokenize: boolean,
  queryLower: string,
  lineNumber: number,
): ReactNode {
  if (!line) return ' ';
  if (!tokenize) return renderHighlightedSegment(line, queryLower, `l${lineNumber}`);
  const tokens = tokenizeCodeLine(line, language);
  return tokens.map((tok, idx) => {
    const cls = TOKEN_CLASS_MAP[tok.kind];
    const inner = renderHighlightedSegment(tok.value, queryLower, `l${lineNumber}t${idx}`);
    return cls ? <span key={idx} className={cls}>{inner}</span> : <span key={idx}>{inner}</span>;
  });
}

function buildLineRowClass(
  lineNo: number,
  initialLine: number | null,
  activeMatchLine: number | null,
  matchSet: Set<number>,
  selectedRange: { start: number; end: number } | null,
): string {
  const classes = ['mbot-fv-code-line'];
  if (selectedRange && lineNo >= selectedRange.start && lineNo <= selectedRange.end) {
    classes.push('mbot-fv-code-line--selected');
  } else if (activeMatchLine === lineNo) classes.push('mbot-fv-code-line--active-match');
  else if (matchSet.has(lineNo)) classes.push('mbot-fv-code-line--match');
  else if (initialLine === lineNo) classes.push('mbot-fv-code-line--target');
  return classes.join(' ');
}

function readLineNoFromNode(node: Node | null, root: HTMLElement | null): number | null {
  if (!node || !root) return null;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  const lineEl = el?.closest<HTMLElement>('[data-fv-line]');
  if (!lineEl || !root.contains(lineEl)) return null;
  const parsed = Number.parseInt(lineEl.dataset.fvLine ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
}

const QUOTE_BAR_STYLE = {
  position: 'sticky' as const,
  top: 0,
  zIndex: 2,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  padding: '6px 12px',
  borderBottom: '1px solid var(--border-subtle)',
  backgroundColor: 'var(--bg-surface)',
};

function LineQuoteActionBar({
  filePath, range, onQuote, onClear,
}: {
  filePath: string; range: { start: number; end: number }; onQuote: () => void; onClear: () => void;
}) {
  const { t } = useTranslation('routines');
  const location = formatQuoteLocationLabel(filePath, range.start, range.end);
  return (
    <div className="mbot-fv-quote-bar" data-testid="fv-line-quote-bar" style={QUOTE_BAR_STYLE}>
      <span data-testid="fv-line-quote-range" style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-secondary)' }}>
        {t('fileViewer.code.selectedRange', { location })}
      </span>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
        <button type="button" className="mbot-fv-icon-btn mbot-fv-icon-btn--active" data-testid="fv-quote-to-composer-btn" onClick={onQuote}>
          <Quote size={12} aria-hidden="true" />
          <span>{t('fileViewer.code.quoteToComposer')}</span>
        </button>
        <button type="button" className="mbot-fv-icon-btn" aria-label={t('fileViewer.code.clearSelectionAria')} title={t('fileViewer.code.clearSelectionAria')} data-testid="fv-quote-clear-btn" onClick={onClear}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function useCodeLineSelection(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  content: string;
  resolvedPath: string;
  language: string;
  lines: readonly string[];
  onQuoteLines?: (quote: FileLineQuote) => void;
}) {
  const { containerRef, content, resolvedPath, language, lines, onQuoteLines } = params;
  const anchorLineRef = useRef<number | null>(null);
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);

  useEffect(() => {
    setSelectedRange(null);
    anchorLineRef.current = null;
  }, [content, resolvedPath]);

  const handleGutterClick = (lineNo: number, event: MouseEvent<HTMLSpanElement>): void => {
    event.stopPropagation();
    if (event.shiftKey && anchorLineRef.current !== null) {
      setSelectedRange({ start: Math.min(anchorLineRef.current, lineNo), end: Math.max(anchorLineRef.current, lineNo) });
      return;
    }
    anchorLineRef.current = lineNo;
    setSelectedRange({ start: lineNo, end: lineNo });
  };

  const handleTextMouseUp = (): void => {
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const startLine = readLineNoFromNode(sel.anchorNode, containerRef.current);
    const endLine = readLineNoFromNode(sel.focusNode, containerRef.current);
    if (startLine && endLine) setSelectedRange({ start: Math.min(startLine, endLine), end: Math.max(startLine, endLine) });
  };

  const handleQuoteSelection = (): void => {
    if (!selectedRange) return;
    const quote = buildFileLineQuote({ path: resolvedPath, startLine: selectedRange.start, endLine: selectedRange.end, language, lines });
    if (!quote) return;
    if (onQuoteLines) onQuoteLines(quote);
    else {
      addQuote(quote);
      const convId = getFileViewerState().conversationId ?? daemonStore.getState().activeConversationId;
      if (convId) showToast({ kind: 'success', title: i18n.t('routines:fileViewer.code.quotedToastTitle'), detail: formatQuoteLocationLabel(quote.path, quote.startLine, quote.endLine) });
    }
    setSelectedRange(null);
  };

  return { selectedRange, setSelectedRange, handleGutterClick, handleTextMouseUp, handleQuoteSelection };
}

function CodeLineRow(props: {
  lineNo: number;
  line: string;
  language: string;
  shouldTokenize: boolean;
  queryLower: string;
  lineNumbers: boolean;
  textClass: string;
  initialLine: number | null;
  activeMatchLine: number | null;
  matchSet: Set<number>;
  selectedRange: { start: number; end: number } | null;
  gutterTitle: string;
  onGutterClick: (lineNo: number, event: MouseEvent<HTMLSpanElement>) => void;
}) {
  const { lineNo, line, language, shouldTokenize, queryLower, lineNumbers, textClass, initialLine, activeMatchLine, matchSet, selectedRange, gutterTitle, onGutterClick } = props;
  const isSelected = Boolean(selectedRange && lineNo >= selectedRange.start && lineNo <= selectedRange.end);
  return (
    <div
      data-fv-line={lineNo}
      className={buildLineRowClass(lineNo, initialLine, activeMatchLine, matchSet, selectedRange)}
      style={isSelected ? { backgroundColor: 'var(--status-info-soft)', boxShadow: 'inset 2px 0 0 var(--focus-ring)' } : undefined}
    >
      {lineNumbers && (
        <span
          className="mbot-fv-code-gutter"
          role="button"
          tabIndex={-1}
          title={gutterTitle}
          style={{ cursor: 'pointer' }}
          onClick={(e) => onGutterClick(lineNo, e)}
        >
          {lineNo}
        </span>
      )}
      <span className={textClass}>{renderCodeLineContent(line, language, shouldTokenize, queryLower, lineNo)}</span>
    </div>
  );
}

export function FileViewerCodeView(props: FileViewerCodeViewProps) {
  const { t } = useTranslation('routines');
  const { content, language, initialLine, lineNumbers, wordWrap, searchQuery, activeMatchLine, matchLines, filePath, onQuoteLines } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(() => content.split(/\r\n|\r|\n/), [content]);
  const matchSet = useMemo(() => new Set(matchLines), [matchLines]);
  const queryLower = searchQuery.trim().toLowerCase();
  const shouldTokenize = lines.length <= MAX_HIGHLIGHTED_LINES;
  const scrollTargetLine = activeMatchLine ?? initialLine;
  const resolvedPath = (filePath ?? getFileViewerState().filePath ?? 'snippet').trim() || 'snippet';
  const sel = useCodeLineSelection({ containerRef, content, resolvedPath, language, lines, onQuoteLines });

  useEffect(() => {
    if (!scrollTargetLine || !containerRef.current) return;
    const raf = globalThis.requestAnimationFrame(() => {
      const target = containerRef.current?.querySelector<HTMLElement>(`[data-fv-line="${scrollTargetLine}"]`);
      target?.scrollIntoView({ block: 'center', behavior: 'auto' });
    });
    return () => globalThis.cancelAnimationFrame(raf);
  }, [scrollTargetLine, content]);

  const textClass = wordWrap ? 'mbot-fv-code-text mbot-fv-code-text--wrap' : 'mbot-fv-code-text';
  return (
    <div ref={containerRef} className="mbot-fv-code-scroll" onMouseUp={sel.handleTextMouseUp}>
      {sel.selectedRange ? (
        <LineQuoteActionBar filePath={resolvedPath} range={sel.selectedRange} onQuote={sel.handleQuoteSelection} onClear={() => sel.setSelectedRange(null)} />
      ) : null}
      {lines.map((line, index) => (
        <CodeLineRow
          key={index + 1} lineNo={index + 1} line={line} language={language} shouldTokenize={shouldTokenize}
          queryLower={queryLower} lineNumbers={lineNumbers} textClass={textClass} initialLine={initialLine}
          activeMatchLine={activeMatchLine} matchSet={matchSet} selectedRange={sel.selectedRange}
          gutterTitle={t('fileViewer.code.gutterTitle', { lineNo: index + 1 })}
          onGutterClick={sel.handleGutterClick}
        />
      ))}
    </div>
  );
}
