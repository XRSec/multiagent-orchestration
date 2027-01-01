/**
 * Purpose: Safe React JSX Markdown renderer with incremental streaming block memoization and deferred code highlighting.
 * Context: Renders user/partner message bodies and streaming assistant text without dangerouslySetInnerHTML.
 * Exports/Usage: Import MarkdownContent and MarkdownContentProps from './MarkdownContent.tsx'.
 * Prerequisites: React 19, lucide-react, ./markdownParser.ts, ./markdownStreaming.ts, and ./trajectory.css.
 */
import { Fragment, memo, startTransition, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Copy, FileText } from 'lucide-react';
import {
  parseMarkdownBlocks,
  tokenizeCodeLine,
  type MarkdownBlock,
} from './markdownParser.ts';
import {
  CODE_HIGHLIGHT_IDLE_MS,
  computeIncrementalSettledBlocks,
  splitMarkdownForStreaming,
  type SettledMarkdownCache,
} from './markdownStreaming.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  formatQuoteLocationLabel,
  parseFileLineQuoteMeta,
} from '../file-viewer/fileViewerLineQuote.ts';
import {
  extractFenceInfosForCodeBlocks,
  formatMarkdownLinkTooltip,
  mapBlockFenceInfos,
  openWorkspaceFileRef,
  renderHeading,
  renderInlineSpans,
  renderTableBlock,
} from './MarkdownContentHelpers.tsx';
import '../file-viewer/fileViewer.css';
import './trajectory.css';

export { formatMarkdownLinkTooltip };

export interface MarkdownContentProps {
  content: string;
  className?: string;
  streaming?: boolean;
}

const EMPTY_BLOCKS: readonly MarkdownBlock[] = [];
const LONG_CODE_LINE_THRESHOLD = 16;
export const COLLAPSED_CODE_PREVIEW_LINES = 20;
export const MAX_TOKENIZED_CODE_LINES = 400;

const CodePlainBody = memo(function CodePlainBody({ code, deferred = false }: { code: string; deferred?: boolean }) {
  return (
    <pre className="mbot-md__code-pre" dir="ltr" data-code-deferred={deferred ? 'true' : undefined}>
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

function CodeBlockHeader({
  normalizedLang, lineCountLabel, quoteMeta, copied, onCopy,
}: {
  normalizedLang: string;
  lineCountLabel: string;
  quoteMeta: ReturnType<typeof parseFileLineQuoteMeta>;
  copied: boolean;
  onCopy: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const quoteLocation = quoteMeta ? formatQuoteLocationLabel(quoteMeta.path, quoteMeta.startLine, quoteMeta.endLine) : null;
  return (
    <div className="mbot-md__code-head">
      <div className="mbot-md__code-meta">
        <span className="mbot-md__code-lang">{normalizedLang}</span>
        <span className="mbot-md__code-sep" aria-hidden="true">·</span>
        <span className="mbot-md__code-lines">{lineCountLabel}</span>
        {quoteMeta && quoteLocation ? (
          <button
            type="button" className="mbot-file-ref-chip" data-testid="md-code-quote-badge"
            title={t('chat:markdown.openQuotedFile', { location: quoteLocation })}
            onClick={() => openWorkspaceFileRef({ filePath: quoteMeta.path, line: quoteMeta.startLine })}
          >
            <FileText className="mbot-file-ref-chip-icon" size={12} aria-hidden="true" />
            <span className="mbot-file-ref-chip-label">{quoteLocation}</span>
          </button>
        ) : null}
      </div>
      <button type="button" className={`mbot-md__copy-btn ${copied ? 'mbot-md__copy-btn--copied' : ''}`} onClick={onCopy} aria-label={t('chat:markdown.copyCodeAria')}>
        {copied ? <span>{t('chat:markdown.copiedCheck')}</span> : <><Copy size={11} aria-hidden="true" /><span>{t('common:copy')}</span></>}
      </button>
    </div>
  );
}

function CodeExpandToggle({
  expanded,
  lineCount,
  controlsId,
  onToggle,
}: {
  expanded: boolean;
  lineCount: number;
  controlsId: string;
  onToggle: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-md__code-toggle-bar">
      <button
        type="button"
        className="mbot-md__code-toggle"
        aria-expanded={expanded}
        aria-controls={controlsId}
        data-testid="md-code-expand-toggle"
        onClick={onToggle}
      >
        {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        <span>{expanded ? t('markdown.collapseCode') : t('markdown.expandCodeLines', { count: lineCount })}</span>
      </button>
    </div>
  );
}

function resolveCodeBlockViewMeta(lang: string, code: string, fenceInfo: string) {
  const quoteMeta = parseFileLineQuoteMeta(fenceInfo || lang, code);
  const displayCode = quoteMeta ? quoteMeta.body : code;
  const lines = displayCode.length === 0 ? [''] : displayCode.split('\n');
  const lineCountLabel = displayCode.length === 0 ? '0 lines' : lines.length === 1 ? '1 line' : `${lines.length} lines`;
  const normalizedLang = (quoteMeta?.language || lang).trim().toLowerCase() || 'text';
  return { quoteMeta, displayCode, lines, lineCountLabel, normalizedLang, isCollapsible: lines.length > LONG_CODE_LINE_THRESHOLD };
}

function resolveCodeBodyClass(isCollapsible: boolean, expanded: boolean): string {
  if (!isCollapsible) return 'mbot-md__code-body';
  return `mbot-md__code-body ${expanded ? 'mbot-md__code-body--expanded' : 'mbot-md__code-body--collapsed'}`;
}

const CodeBlockCard = memo(function CodeBlockCard({ lang, code, fenceInfo = '', streaming = false }: {
  lang: string; code: string; fenceInfo?: string; streaming?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const meta = useMemo(() => resolveCodeBlockViewMeta(lang, code, fenceInfo), [lang, code, fenceInfo]);
  const showTokenized = useDeferredStreamingCode(meta.displayCode, streaming);
  const handleCopy = useCallback(() => {
    void copyTextToClipboard(meta.displayCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }, [meta.displayCode]);
  const collapsed = meta.isCollapsible && !expanded;
  const renderedLines = useMemo(
    () => (collapsed ? meta.lines.slice(0, COLLAPSED_CODE_PREVIEW_LINES) : meta.lines),
    [collapsed, meta.lines],
  );
  const renderedCode = useMemo(
    () => (collapsed ? renderedLines.join('\n') : meta.displayCode),
    [collapsed, renderedLines, meta.displayCode],
  );
  const canTokenize = showTokenized && renderedLines.length <= MAX_TOKENIZED_CODE_LINES;

  return (
    <div
      className={`mbot-md__code-wrap${meta.quoteMeta ? ' mbot-md__code-wrap--quote' : ''}`}
      data-testid={meta.quoteMeta ? 'md-quote-code-card' : undefined}
      style={meta.quoteMeta ? { borderColor: 'var(--focus-ring)' } : undefined}
    >
      <CodeBlockHeader normalizedLang={meta.normalizedLang} lineCountLabel={meta.lineCountLabel} quoteMeta={meta.quoteMeta} copied={copied} onCopy={handleCopy} />
      <div id={bodyId} className={resolveCodeBodyClass(meta.isCollapsible, expanded)} data-code-collapsed={collapsed ? 'true' : undefined}>
        {canTokenize ? <CodeTokenizedBody lines={renderedLines} lang={meta.normalizedLang} /> : <CodePlainBody code={renderedCode} deferred={!showTokenized} />}
      </div>
      {meta.isCollapsible ? (
        <CodeExpandToggle expanded={expanded} lineCount={meta.lines.length} controlsId={bodyId} onToggle={() => setExpanded((prev) => !prev)} />
      ) : null}
    </div>
  );
});

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  block, blockKey, fenceInfo = '', streaming,
}: {
  block: MarkdownBlock; blockKey: string; fenceInfo?: string; streaming: boolean;
}) {
  switch (block.type) {
    case 'heading': return renderHeading(block.depth, block.spans, blockKey);
    case 'paragraph': return <p className="mbot-md__p chat-content-text">{renderInlineSpans(block.spans, blockKey)}</p>;
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul';
      return (
        <ListTag className="mbot-md__list">
          {block.items.map((item, itemIdx) => {
            const level = block.itemLevels?.[itemIdx] ?? 0;
            const cls = level > 0 ? `chat-content-text mbot-md__li--l${level}` : 'chat-content-text';
            return <li key={`${blockKey}-li-${itemIdx}`} className={cls}>{renderInlineSpans(item, `${blockKey}-li-${itemIdx}`)}</li>;
          })}
        </ListTag>
      );
    }
    case 'blockquote':
      return (
        <blockquote className="mbot-md__quote chat-content-text">
          {block.lines.map((line, lineIdx) => <div key={`${blockKey}-q-${lineIdx}`}>{renderInlineSpans(line, `${blockKey}-q-${lineIdx}`)}</div>)}
        </blockquote>
      );
    case 'code': return <CodeBlockCard lang={block.lang} code={block.code} fenceInfo={fenceInfo} streaming={streaming} />;
    case 'table': return renderTableBlock(block.headers, block.aligns, block.rows, blockKey);
    case 'hr': return <hr className="mbot-md__hr" />;
  }
});

const MemoSettledBlockList = memo(function MemoSettledBlockList({
  blocks, fenceInfos,
}: {
  blocks: readonly MarkdownBlock[]; fenceInfos: readonly string[];
}) {
  const blockFenceInfos = useMemo(() => mapBlockFenceInfos(blocks, fenceInfos), [blocks, fenceInfos]);
  return (
    <>
      {blocks.map((block, idx) => (
        <MemoMarkdownBlock key={`md-s-${idx}`} block={block} blockKey={`md-s-${idx}`} fenceInfo={blockFenceInfos[idx]} streaming={false} />
      ))}
    </>
  );
});

export const MarkdownContent = memo(function MarkdownContent({ content, className = '', streaming = false }: MarkdownContentProps) {
  const settledCacheRef = useRef<SettledMarkdownCache | null>(null);
  const { settledSource, trailingSource } = useMemo(() => splitMarkdownForStreaming(content, streaming), [content, streaming]);
  const settledBlocks = useMemo(() => {
    const next = computeIncrementalSettledBlocks(settledSource, settledCacheRef.current);
    settledCacheRef.current = next;
    return next.blocks;
  }, [settledSource]);
  const trailingBlocks = useMemo(() => (trailingSource ? parseMarkdownBlocks(trailingSource) : EMPTY_BLOCKS), [trailingSource]);
  const settledFenceInfos = useMemo(() => extractFenceInfosForCodeBlocks(settledSource), [settledSource]);
  const trailingFenceInfos = useMemo(
    () => mapBlockFenceInfos(trailingBlocks, extractFenceInfosForCodeBlocks(trailingSource)),
    [trailingBlocks, trailingSource],
  );
  const classes = ['mbot-md', className].filter(Boolean).join(' ');

  return (
    <div className={classes}>
      <MemoSettledBlockList blocks={settledBlocks} fenceInfos={settledFenceInfos} />
      {trailingBlocks.map((block, idx) => (
        <MemoMarkdownBlock key={`md-t-${settledBlocks.length + idx}`} block={block} blockKey={`md-t-${settledBlocks.length + idx}`} fenceInfo={trailingFenceInfos[idx]} streaming={streaming} />
      ))}
    </div>
  );
});
