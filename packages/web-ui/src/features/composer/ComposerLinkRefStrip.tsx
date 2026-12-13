/**
 * Purpose: Preview strip above ComposerBar textarea for pasted MBot internal workbench deep links (?conv=...).
 * Context: Shows resolved conversation title, kind pill, click-to-jump navigation, and × button to remove the URL from draft.
 * Exports/Usage: Export ComposerLinkRefStrip and ComposerLinkRefStripProps from './ComposerLinkRefStrip.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../utils/workbenchLinkChip.ts, ../chat/WorkbenchLinkChip.tsx.
 */
import { useMemo, type MouseEvent } from 'react';
import { FileCode, X } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractInternalWorkbenchLinks,
  type ParsedInternalWorkbenchLink,
} from '../../utils/workbenchLinkChip.ts';
import {
  WorkbenchLinkChip,
  resolveWorkbenchLinkDisplayTitle,
} from '../chat/WorkbenchLinkChip.tsx';
import { formatQuoteLocationLabel } from '../file-viewer/fileViewerLineQuote.ts';
import { openFileViewer } from '../file-viewer/fileViewerStore.ts';
import { removeQuote, useComposerQuotes, type ComposerQuoteEntry } from './composerQuoteStore.ts';
import '../chat/workbenchLinkChip.css';

export interface ComposerLinkRefStripProps {
  readonly draft: string;
  readonly onRemoveLink: (href: string) => void;
}

function ComposerLinkRefItem({
  link,
  onRemove,
}: {
  readonly link: ParsedInternalWorkbenchLink;
  readonly onRemove: (href: string) => void;
}) {
  const conversationTitle = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === link.convId)?.title,
  );
  const displayTitle = resolveWorkbenchLinkDisplayTitle(link.convId, conversationTitle);

  const handleRemove = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    onRemove(link.href);
  };

  return (
    <div className="mbot-composer-link-item" role="listitem">
      <WorkbenchLinkChip link={link} className="mbot-workbench-link-chip--composer" />
      <button
        type="button"
        className="mbot-composer-link-item__remove"
        aria-label={`移除引用 ${displayTitle}`}
        title="从草稿中移除此链接"
        data-testid="composer-link-ref-remove"
        onClick={handleRemove}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function formatShortQuotePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function ComposerFileQuoteChip({ quote }: { readonly quote: ComposerQuoteEntry }) {
  const fullLabel = formatQuoteLocationLabel(quote.path, quote.startLine, quote.endLine);
  const shortLabel = formatQuoteLocationLabel(formatShortQuotePath(quote.path), quote.startLine, quote.endLine);

  const handleOpen = (): void => {
    const st = daemonStore.getState();
    const convId = st.activeConversationId ?? undefined;
    const cwd = convId ? st.conversations.find((c) => c.id === convId)?.cwd : undefined;
    openFileViewer({ filePath: quote.path, initialLine: quote.startLine, cwd, conversationId: convId });
  };

  return (
    <div className="mbot-composer-link-item" role="listitem" data-testid="composer-quote-chip">
      <button
        type="button"
        className="mbot-workbench-link-chip mbot-workbench-link-chip--composer"
        title={`打开引用代码: ${fullLabel}`}
        onClick={handleOpen}
      >
        <span className="mbot-workbench-link-chip__icon" aria-hidden="true">
          <FileCode size={12} />
        </span>
        <span className="mbot-workbench-link-chip__label">{shortLabel}</span>
        <span className="mbot-workbench-link-chip__kind">{quote.language || 'code'}</span>
      </button>
      <button
        type="button"
        className="mbot-composer-link-item__remove"
        aria-label={`移除代码引用 ${fullLabel}`}
        title="移除此代码引用"
        data-testid="composer-quote-ref-remove"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          removeQuote(quote.id);
        }}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ComposerLinkRefStrip({ draft, onRemoveLink }: ComposerLinkRefStripProps) {
  const links = useMemo(() => extractInternalWorkbenchLinks(draft), [draft]);
  const quotes = useComposerQuotes();
  if (links.length === 0 && quotes.length === 0) return null;

  return (
    <div
      className="mbot-composer-link-strip"
      role="list"
      aria-label="引用的工作台链接与代码片段"
      data-testid="composer-link-ref-strip"
    >
      {quotes.map((quote) => (
        <ComposerFileQuoteChip key={quote.id} quote={quote} />
      ))}
      {links.map((link) => (
        <ComposerLinkRefItem key={link.href} link={link} onRemove={onRemoveLink} />
      ))}
    </div>
  );
}
