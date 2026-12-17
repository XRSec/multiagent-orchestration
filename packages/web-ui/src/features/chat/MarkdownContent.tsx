/**
 * Purpose: Safe React JSX Markdown renderer with incremental streaming block memoization and deferred code highlighting.
 * Context: Renders user/partner message bodies and streaming assistant text without dangerouslySetInnerHTML.
 * Exports/Usage: Import MarkdownContent and MarkdownContentProps from './MarkdownContent.tsx'.
 * Prerequisites: React 19, lucide-react, ./markdownParser.ts, ./markdownStreaming.ts, and ./trajectory.css.
 */
import { Fragment, memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FileText } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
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
import {
  formatQuoteLocationLabel,
  parseFileLineQuoteMeta,
} from '../file-viewer/fileViewerLineQuote.ts';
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
      title={i18n.t('chat:markdown.openFileTitle', { target: fullTarget })}
    >
      <FileText className="mbot-file-ref-chip-icon" size={12} aria-hidden="true" />
      <span className="mbot-file-ref-chip-label">{formatFileChipLabel(ref)}</span>
    </button>
  );
}

const NON_HTTP_DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:']);
const RELATIVE_LINK_PREFIX_RE = /^(?:\/|#|\.\.?\/)/;

function formatHttpLinkTooltip(trimmed: string): string {
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname || parsed.host || 'unknown';
    const hasPunycode = hostname.toLowerCase().split('.').some((label) => label.startsWith('xn--'));
    if (hasPunycode) {
      return i18n.t('chat:markdown.punycodeWarn', { hostname, href: parsed.href });
    }
    return `${hostname} · ${parsed.href}`;
  } catch {
    return i18n.t('chat:markdown.invalidUrlWarn', { url: trimmed });
  }
}

export function formatMarkdownLinkTooltip(href: string): string {
  const trimmed = href.trim();
  if (!trimmed) return '';
  if (RELATIVE_LINK_PREFIX_RE.test(trimmed)) return i18n.t('chat:markdown.relativeLink', { url: trimmed });
  const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http:' && scheme !== 'https:') {
    const dangerHint = NON_HTTP_DANGEROUS_SCHEMES.has(scheme) ? i18n.t('chat:markdown.dangerousSchemeHint') : '';
    return i18n.t('chat:markdown.nonHttpWarn', { scheme, hint: dangerHint, url: trimmed });
  }
  return formatHttpLinkTooltip(trimmed);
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
        title={i18n.t('chat:markdown.openFileTitle', { target: `${ref.filePath}${ref.line ? `:${ref.line}` : ''}` })}
      >
        {displayLabel}
      </a>
    );
  }
  if (/^file:/i.test(href.trim())) return <span key={key}>{label}</span>;
  const tooltip = formatMarkdownLinkTooltip(href);
  return (
    <a
      key={key}
      className="mbot-md__link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={tooltip || undefined}
    >
      {label}
    </a>
  );
}

function renderInlineSpans(spans: readonly MarkdownInlineSpan[], keyPrefix: string): ReactNode[] {
  return spans.map((span, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (span.type) {
      case 'bold': return <strong key={key}>{span.children ? renderInlineSpans(span.children, key) : span.text}</strong>;
      case 'italic': return <em key={key}>{span.children ? renderInlineSpans(span.children, key) : span.text}</em>;
      case 'strike': return <del key={key}>{span.children ? renderInlineSpans(span.children, key) : span.text}</del>;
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

function extractFenceInfosForCodeBlocks(markdown: string): string[] {
  const infos: string[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        infos.push(trimmed.slice(3).trim());
        inFence = true;
      } else {
        inFence = false;
      }
    }
  }
  return infos;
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

const CodeBlockCard = memo(function CodeBlockCard({ lang, code, fenceInfo = '', streaming = false }: {
  lang: string; code: string; fenceInfo?: string; streaming?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const quoteMeta = useMemo(() => parseFileLineQuoteMeta(fenceInfo || lang, code), [fenceInfo, lang, code]);
  const displayCode = quoteMeta ? quoteMeta.body : code;
  const showTokenized = useDeferredStreamingCode(displayCode, streaming);
  const lines = useMemo(() => (displayCode.length === 0 ? [''] : displayCode.split('\n')), [displayCode]);
  const lineCountLabel = displayCode.length === 0 ? '0 lines' : lines.length === 1 ? '1 line' : `${lines.length} lines`;
  const normalizedLang = (quoteMeta?.language || lang).trim().toLowerCase() || 'text';
  const handleCopy = useCallback(() => {
    void copyTextToClipboard(displayCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }, [displayCode]);

  return (
    <div
      className={`mbot-md__code-wrap${quoteMeta ? ' mbot-md__code-wrap--quote' : ''}`}
      data-testid={quoteMeta ? 'md-quote-code-card' : undefined}
      style={quoteMeta ? { borderColor: 'var(--focus-ring)' } : undefined}
    >
      <CodeBlockHeader normalizedLang={normalizedLang} lineCountLabel={lineCountLabel} quoteMeta={quoteMeta} copied={copied} onCopy={handleCopy} />
      {showTokenized ? <CodeTokenizedBody lines={lines} lang={normalizedLang} /> : <CodePlainBody code={displayCode} />}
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

function mapBlockFenceInfos(blocks: readonly MarkdownBlock[], fenceInfos: readonly string[]): string[] {
  let codeIdx = 0;
  return blocks.map((block) => {
    if (block.type !== 'code') return '';
    const info = fenceInfos[codeIdx] ?? '';
    codeIdx += 1;
    return info;
  });
}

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
