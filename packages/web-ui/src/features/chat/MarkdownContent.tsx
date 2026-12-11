/**
 * Purpose: Safe React JSX Markdown renderer with incremental streaming block memoization and deferred code highlighting.
 * Context: Renders user/partner message bodies and streaming assistant text without dangerouslySetInnerHTML.
 * Exports/Usage: Import MarkdownContent and MarkdownContentProps from './MarkdownContent.tsx'.
 * Prerequisites: React 19, lucide-react, ./markdownParser.ts, ./markdownStreaming.ts, and ./trajectory.css.
 */
import { Fragment, memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Copy, FileText } from 'lucide-react';
import {
  parseMarkdownBlocks,
  tokenizeCodeLine,
  type MarkdownBlock,
  type MarkdownInlineSpan,
} from './markdownParser.ts';
import {
  CODE_HIGHLIGHT_IDLE_MS,
  computeIncrementalSettledBlocks,
  splitMarkdownForStreaming,
  type SettledMarkdownCache,
} from './markdownStreaming.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { parseInternalWorkbenchLink } from '../../utils/workbenchLinkChip.ts';
import { WorkbenchLinkChip } from './WorkbenchLinkChip.tsx';
import {
  formatFileChipLabel,
  isInlineFileChipCandidate,
  openFileViewer,
  parseFileReference,
  type ParsedFileReference,
} from '../file-viewer/index.ts';
import '../file-viewer/fileViewer.css';
import './trajectory.css';

export interface MarkdownContentProps {
  content: string;
  className?: string;
  streaming?: boolean;
}

const EMPTY_BLOCKS: readonly MarkdownBlock[] = [];

function openWorkspaceFileRef(ref: ParsedFileReference): void {
  const st = daemonStore.getState();
  const convId = st.activeConversationId ?? undefined;
  const cwd = convId ? st.conversations.find((c) => c.id === convId)?.cwd : undefined;
  openFileViewer({ filePath: ref.filePath, initialLine: ref.line, cwd, conversationId: convId });
}

function renderCodeSpan(text: string, key: string): ReactNode {
  const ref = parseFileReference(text);
  if (!isInlineFileChipCandidate(text, ref)) {
    return <code key={key} className="mbot-md__inline-code">{text}</code>;
  }
  const fullTarget = `${ref.filePath}${ref.line ? `:${ref.line}` : ''}`;
  return (
    <button
      key={key}
      type="button"
      className="mbot-file-ref-chip"
      onClick={() => openWorkspaceFileRef(ref)}
      title={`打开文件: ${fullTarget}`}
    >
      <FileText className="mbot-file-ref-chip-icon" size={12} aria-hidden="true" />
      <span className="mbot-file-ref-chip-label">{formatFileChipLabel(ref)}</span>
    </button>
  );
}

function renderLinkSpan(href: string, label: string, key: string): ReactNode {
  const internalLink = parseInternalWorkbenchLink(href);
  if (internalLink) {
    const trimmedLabel = label.trim();
    const trimmedHref = href.trim();
    const explicitLabel = trimmedLabel && trimmedLabel !== trimmedHref ? trimmedLabel : undefined;
    return <WorkbenchLinkChip key={key} link={internalLink} explicitLabel={explicitLabel} />;
  }
  const ref = parseFileReference(href);
  if (ref) {
    const trimmedHref = href.trim();
    const displayLabel =
      label.trim() === trimmedHref && isInlineFileChipCandidate(trimmedHref, ref)
        ? formatFileChipLabel(ref)
        : label;
    return (
      <a
        key={key}
        className="mbot-md__link"
        href={href}
        onClick={(e) => { e.preventDefault(); openWorkspaceFileRef(ref); }}
        title={`打开文件: ${ref.filePath}${ref.line ? `:${ref.line}` : ''}`}
      >
        {displayLabel}
      </a>
    );
  }
  return (
    <a key={key} className="mbot-md__link" href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}

function renderInlineSpans(spans: readonly MarkdownInlineSpan[], keyPrefix: string): ReactNode[] {
  return spans.map((span, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (span.type) {
      case 'bold': return <strong key={key}>{span.text}</strong>;
      case 'italic': return <em key={key}>{span.text}</em>;
      case 'strike': return <del key={key}>{span.text}</del>;
      case 'code': return renderCodeSpan(span.text, key);
      case 'link': return renderLinkSpan(span.href, span.label, key);
      case 'text': return <Fragment key={key}>{span.text}</Fragment>;
    }
  });
}

const CodePlainBody = memo(function CodePlainBody({ code }: { code: string }) {
  return (
    <pre className="mbot-md__code-pre" dir="ltr" data-code-deferred="true">
      <code>{code}</code>
    </pre>
  );
});

const CodeTokenizedBody = memo(function CodeTokenizedBody({ lines, lang }: { lines: readonly string[]; lang: string }) {
  const tokenizedLines = useMemo(() => lines.map((line) => tokenizeCodeLine(line, lang)), [lines, lang]);
  return (
    <pre className="mbot-md__code-pre" dir="ltr">
      <code>
        {tokenizedLines.map((tokens, lineIdx) => (
          <Fragment key={lineIdx}>
            {tokens.map((tok, tokIdx) =>
              tok.kind === 'plain'
                ? <Fragment key={tokIdx}>{tok.value}</Fragment>
                : <span key={tokIdx} className={`mbot-tok-${tok.kind}`}>{tok.value}</span>,
            )}
            {lineIdx < tokenizedLines.length - 1 ? '\n' : null}
          </Fragment>
        ))}
      </code>
    </pre>
  );
});

function useDeferredStreamingCode(code: string, streaming: boolean): boolean {
  const [debouncedCode, setDebouncedCode] = useState<string | null>(streaming ? null : code);
  useEffect(() => {
    if (!streaming) return undefined;
    const timer = window.setTimeout(() => {
      startTransition(() => setDebouncedCode(code));
    }, CODE_HIGHLIGHT_IDLE_MS);
    return () => window.clearTimeout(timer);
  }, [code, streaming]);
  return !streaming || debouncedCode === code;
}

const CodeBlockCard = memo(function CodeBlockCard({ lang, code, streaming = false }: { lang: string; code: string; streaming?: boolean }) {
  const [copied, setCopied] = useState(false);
  const showTokenized = useDeferredStreamingCode(code, streaming);
  const lines = useMemo(() => (code.length === 0 ? [''] : code.split('\n')), [code]);
  const lineCountLabel = code.length === 0 ? '0 lines' : lines.length === 1 ? '1 line' : `${lines.length} lines`;
  const normalizedLang = lang.trim() ? lang.trim().toLowerCase() : 'text';

  const handleCopy = useCallback(() => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }, [code]);

  return (
    <div className="mbot-md__code-wrap">
      <div className="mbot-md__code-head">
        <div className="mbot-md__code-meta">
          <span className="mbot-md__code-lang">{normalizedLang}</span>
          <span className="mbot-md__code-sep" aria-hidden="true">·</span>
          <span className="mbot-md__code-lines">{lineCountLabel}</span>
        </div>
        <button
          type="button"
          className={`mbot-md__copy-btn ${copied ? 'mbot-md__copy-btn--copied' : ''}`}
          onClick={handleCopy}
          aria-label="复制代码块"
        >
          {copied ? <span>✓ 已复制</span> : <><Copy size={11} aria-hidden="true" /><span>复制</span></>}
        </button>
      </div>
      {showTokenized ? <CodeTokenizedBody lines={lines} lang={normalizedLang} /> : <CodePlainBody code={code} />}
    </div>
  );
});

function renderHeading(depth: number, spans: readonly MarkdownInlineSpan[], key: string): ReactNode {
  const cls = `mbot-md__h mbot-md__h${Math.min(6, Math.max(1, depth))} chat-content-text`;
  const children = renderInlineSpans(spans, key);
  if (depth === 1) return <h1 key={key} className={cls}>{children}</h1>;
  if (depth === 2) return <h2 key={key} className={cls}>{children}</h2>;
  if (depth === 3) return <h3 key={key} className={cls}>{children}</h3>;
  if (depth === 4) return <h4 key={key} className={cls}>{children}</h4>;
  if (depth === 5) return <h5 key={key} className={cls}>{children}</h5>;
  return <h6 key={key} className={cls}>{children}</h6>;
}

function renderTableBlock(
  headers: readonly MarkdownInlineSpan[][],
  aligns: readonly ('left' | 'center' | 'right' | null)[],
  rows: readonly MarkdownInlineSpan[][][],
  key: string,
): ReactNode {
  return (
    <div key={key} className="mbot-md__table-wrap">
      <table className="mbot-md__table">
        <thead>
          <tr>
            {headers.map((cell, cIdx) => (
              <th key={`${key}-h-${cIdx}`} style={{ textAlign: aligns[cIdx] ?? 'start' }}>
                {renderInlineSpans(cell, `${key}-h-${cIdx}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rIdx) => (
            <tr key={`${key}-r-${rIdx}`}>
              {row.map((cell, cIdx) => (
                <td key={`${key}-c-${rIdx}-${cIdx}`} style={{ textAlign: aligns[cIdx] ?? 'start' }}>
                  {renderInlineSpans(cell, `${key}-c-${rIdx}-${cIdx}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  block, blockKey, streaming,
}: {
  block: MarkdownBlock; blockKey: string; streaming: boolean;
}) {
  switch (block.type) {
    case 'heading': return renderHeading(block.depth, block.spans, blockKey);
    case 'paragraph': return <p className="mbot-md__p chat-content-text">{renderInlineSpans(block.spans, blockKey)}</p>;
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul';
      return (
        <ListTag className="mbot-md__list">
          {block.items.map((item, itemIdx) => (
            <li key={`${blockKey}-li-${itemIdx}`} className="chat-content-text">{renderInlineSpans(item, `${blockKey}-li-${itemIdx}`)}</li>
          ))}
        </ListTag>
      );
    }
    case 'blockquote':
      return (
        <blockquote className="mbot-md__quote chat-content-text">
          {block.lines.map((line, lineIdx) => <div key={`${blockKey}-q-${lineIdx}`}>{renderInlineSpans(line, `${blockKey}-q-${lineIdx}`)}</div>)}
        </blockquote>
      );
    case 'code': return <CodeBlockCard lang={block.lang} code={block.code} streaming={streaming} />;
    case 'table': return renderTableBlock(block.headers, block.aligns, block.rows, blockKey);
    case 'hr': return <hr className="mbot-md__hr" />;
  }
});

const MemoSettledBlockList = memo(function MemoSettledBlockList({ blocks }: { blocks: readonly MarkdownBlock[] }) {
  return (
    <>
      {blocks.map((block, idx) => (
        <MemoMarkdownBlock key={`md-s-${idx}`} block={block} blockKey={`md-s-${idx}`} streaming={false} />
      ))}
    </>
  );
});

export const MarkdownContent = memo(function MarkdownContent({
  content, className = '', streaming = false,
}: MarkdownContentProps) {
  const settledCacheRef = useRef<SettledMarkdownCache | null>(null);
  const { settledSource, trailingSource } = useMemo(
    () => splitMarkdownForStreaming(content, streaming),
    [content, streaming],
  );
  const settledBlocks = useMemo(() => {
    const next = computeIncrementalSettledBlocks(settledSource, settledCacheRef.current);
    settledCacheRef.current = next;
    return next.blocks;
  }, [settledSource]);
  const trailingBlocks = useMemo(
    () => (trailingSource ? parseMarkdownBlocks(trailingSource) : EMPTY_BLOCKS),
    [trailingSource],
  );
  const classes = ['mbot-md', className].filter(Boolean).join(' ');

  return (
    <div className={classes}>
      <MemoSettledBlockList blocks={settledBlocks} />
      {trailingBlocks.map((block, idx) => (
        <MemoMarkdownBlock
          key={`md-t-${settledBlocks.length + idx}`}
          block={block}
          blockKey={`md-t-${settledBlocks.length + idx}`}
          streaming={streaming}
        />
      ))}
    </div>
  );
});
