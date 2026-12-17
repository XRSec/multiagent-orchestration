/**
 * Purpose: Quote chip strip above ComposerBar and HeroComposer editors for attached file-line code selections.
 * Context: Displays ComposerFileQuoteChip pills with click-to-open and remove actions; /skill and mbot:// chips render inline via ComposerRichEditor.
 * Exports/Usage: Export ComposerLinkRefStrip and ComposerLinkRefStripProps from './ComposerLinkRefStrip.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../file-viewer/*, ./composerQuoteStore.ts.
 */
import { useTranslation } from 'react-i18next';
import { FileCode, X } from 'lucide-react';
import '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { formatQuoteLocationLabel } from '../file-viewer/fileViewerLineQuote.ts';
import { openFileViewer } from '../file-viewer/fileViewerStore.ts';
import { removeQuote, useComposerQuotes, type ComposerQuoteEntry } from './composerQuoteStore.ts';
import type { DiscoveredSkillSummary } from '../../types/index.ts';
import '../chat/workbenchLinkChip.css';

export interface ComposerLinkRefStripProps {
  readonly draft?: string;
  readonly onRemoveLink?: (href: string) => void;
  readonly onRemoveSkill?: (skillId: string) => void;
  readonly availableSkills?: readonly DiscoveredSkillSummary[];
}

function formatShortQuotePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function ComposerFileQuoteChip({ quote }: { readonly quote: ComposerQuoteEntry }) {
  const { t } = useTranslation('composer');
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
        title={t('linkStrip.openQuoteTitle', { location: fullLabel })}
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
        aria-label={t('linkStrip.removeQuoteAria', { location: fullLabel })}
        title={t('linkStrip.removeQuoteTitle')}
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

export function ComposerLinkRefStrip(_props: ComposerLinkRefStripProps) {
  const { t } = useTranslation('composer');
  const quotes = useComposerQuotes();
  if (quotes.length === 0) return null;

  return (
    <div
      className="mbot-composer-link-strip"
      role="list"
      aria-label={t('linkStrip.listAria')}
      data-testid="composer-link-ref-strip"
    >
      {quotes.map((quote) => (
        <ComposerFileQuoteChip key={quote.id} quote={quote} />
      ))}
    </div>
  );
}
