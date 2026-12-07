/**
 * Purpose: Syntax-highlighted code/source viewer with line numbers, word wrap, target-line reveal, and search highlighting.
 * Context: Used by FileViewerRenderers for code, source toggles, and formatted/raw JSON views.
 * Exports/Usage: Export FileViewerCodeView.
 * Prerequisites: React 19, ../chat/markdownParser.ts, and ../chat/trajectory.css token classes.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { tokenizeCodeLine, type CodeToken } from '../chat/markdownParser.ts';

export interface FileViewerCodeViewProps {
  content: string;
  language: string;
  initialLine: number | null;
  lineNumbers: boolean;
  wordWrap: boolean;
  searchQuery: string;
  activeMatchLine: number | null;
  matchLines: readonly number[];
}

const TOKEN_CLASS_MAP: Record<CodeToken['kind'], string> = {
  keyword: 'mbot-tok-keyword',
  string: 'mbot-tok-string',
  number: 'mbot-tok-number',
  comment: 'mbot-tok-comment',
  operator: 'mbot-tok-operator',
  plain: '',
};

const MAX_HIGHLIGHTED_LINES = 4000;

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

function buildLineRowClass(lineNo: number, initialLine: number | null, activeMatchLine: number | null, matchSet: Set<number>): string {
  const classes = ['mbot-fv-code-line'];
  if (activeMatchLine === lineNo) classes.push('mbot-fv-code-line--active-match');
  else if (matchSet.has(lineNo)) classes.push('mbot-fv-code-line--match');
  else if (initialLine === lineNo) classes.push('mbot-fv-code-line--target');
  return classes.join(' ');
}

export function FileViewerCodeView({
  content,
  language,
  initialLine,
  lineNumbers,
  wordWrap,
  searchQuery,
  activeMatchLine,
  matchLines,
}: FileViewerCodeViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(() => content.split(/\r\n|\r|\n/), [content]);
  const matchSet = useMemo(() => new Set(matchLines), [matchLines]);
  const queryLower = searchQuery.trim().toLowerCase();
  const shouldTokenize = lines.length <= MAX_HIGHLIGHTED_LINES;
  const scrollTargetLine = activeMatchLine ?? initialLine;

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
    <div ref={containerRef} className="mbot-fv-code-scroll">
      {lines.map((line, index) => {
        const lineNo = index + 1;
        return (
          <div
            key={lineNo}
            data-fv-line={lineNo}
            className={buildLineRowClass(lineNo, initialLine, activeMatchLine, matchSet)}
          >
            {lineNumbers && <span className="mbot-fv-code-gutter">{lineNo}</span>}
            <span className={textClass}>
              {renderCodeLineContent(line, language, shouldTokenize, queryLower, lineNo)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
