/**
 * Purpose: Pure rendering and link/fence helpers extracted from MarkdownContent for modularity and line-budget compliance.
 * Context: Provides inline span, file-chip, link tooltip, heading, table, and fence-info helpers without changing MarkdownContent rendering semantics.
 * Exports/Usage: Imported by ./MarkdownContent.tsx; formatMarkdownLinkTooltip is re-exported from MarkdownContent.tsx.
 * Prerequisites: React 19, lucide-react, ../../i18n/index.ts, ./markdownParser.ts, ./WorkbenchLinkChip.tsx, and ../file-viewer/index.ts.
 */
import { Fragment, type ReactNode } from 'react';
import { FileText } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { MarkdownBlock, MarkdownInlineSpan } from './markdownParser.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { parseInternalWorkbenchLink } from '../../utils/workbenchLinkChip.ts';
import { WorkbenchLinkChip } from './WorkbenchLinkChip.tsx';
import {
  formatFileChipLabel,
  isInlineFileChipCandidate,
  openFileViewer,
  parseFileReference,
  type ParsedFileReference,
} from '../file-viewer/index.ts';

const NON_HTTP_DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:']);
const RELATIVE_LINK_PREFIX_RE = /^(?:\/|#|\.\.?\/)/;

export function openWorkspaceFileRef(ref: ParsedFileReference): void {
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

function renderFileRefLink(href: string, label: string, ref: ParsedFileReference, key: string): ReactNode {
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

function renderLinkSpan(href: string, label: string, key: string): ReactNode {
  const internalLink = parseInternalWorkbenchLink(href);
  if (internalLink) {
    const trimmedLabel = label.trim();
    const trimmedHref = href.trim();
    const explicitLabel = trimmedLabel && trimmedLabel !== trimmedHref ? trimmedLabel : undefined;
    return <WorkbenchLinkChip key={key} link={internalLink} explicitLabel={explicitLabel} />;
  }
  const ref = parseFileReference(href);
  if (ref) return renderFileRefLink(href, label, ref, key);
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

function renderStyledSpan(
  Tag: 'strong' | 'em' | 'del',
  span: { text: string; children?: readonly MarkdownInlineSpan[] },
  key: string,
): ReactNode {
  return <Tag key={key}>{span.children ? renderInlineSpans(span.children, key) : span.text}</Tag>;
}

export function renderInlineSpans(spans: readonly MarkdownInlineSpan[], keyPrefix: string): ReactNode[] {
  return spans.map((span, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (span.type) {
      case 'bold': return renderStyledSpan('strong', span, key);
      case 'italic': return renderStyledSpan('em', span, key);
      case 'strike': return renderStyledSpan('del', span, key);
      case 'code': return renderCodeSpan(span.text, key);
      case 'link': return renderLinkSpan(span.href, span.label, key);
      case 'text': return <Fragment key={key}>{span.text}</Fragment>;
    }
  });
}

export function renderHeading(depth: number, spans: readonly MarkdownInlineSpan[], key: string): ReactNode {
  const cls = `mbot-md__h mbot-md__h${Math.min(6, Math.max(1, depth))} chat-content-text`;
  const children = renderInlineSpans(spans, key);
  if (depth === 1) return <h1 key={key} className={cls}>{children}</h1>;
  if (depth === 2) return <h2 key={key} className={cls}>{children}</h2>;
  if (depth === 3) return <h3 key={key} className={cls}>{children}</h3>;
  if (depth === 4) return <h4 key={key} className={cls}>{children}</h4>;
  if (depth === 5) return <h5 key={key} className={cls}>{children}</h5>;
  return <h6 key={key} className={cls}>{children}</h6>;
}

export function renderTableBlock(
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

export function extractFenceInfosForCodeBlocks(markdown: string): string[] {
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

export function mapBlockFenceInfos(blocks: readonly MarkdownBlock[], fenceInfos: readonly string[]): string[] {
  let codeIdx = 0;
  return blocks.map((block) => {
    if (block.type !== 'code') return '';
    const info = fenceInfos[codeIdx] ?? '';
    codeIdx += 1;
    return info;
  });
}
