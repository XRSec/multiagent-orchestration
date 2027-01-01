/**
 * Purpose: Collapse cross-conversation system dispatch envelopes into a Cindy-aligned timeline pill and elevated disclosure card.
 * Context: Renders untrusted body and XML attributes strictly as text nodes without HTML/Markdown execution.
 * Exports/Usage: Export CrossDomainDispatchCard from './CrossDomainDispatchCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../i18n/index.ts, ./crossDomainDispatch.css.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, CornerDownRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import './crossDomainDispatch.css';

export function CrossDomainDispatchCard({ content, initialOpen = false }: { content: string; initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const header = content.match(/^\s*<cross_domain_dispatch\b[^>]*>/)?.[0] ?? '';
  const attr = (key: string) => header.match(new RegExp(`\\s${key}=["']([^"']*)["']`))?.[1] ?? '';
  const body = content.slice(header.length).replace(/<\/cross_domain_dispatch>\s*$/, '').trim();
  const partner = attr('from_partner').replace(/^@/, '');
  const fromConversation = attr('from_conversation');
  const depth = attr('depth');
  const hasSourceMeta = Boolean(fromConversation || depth);
  const label = i18n.t('common:dispatchCard.label', { partner });
  const actionLabel = i18n.t(open ? 'common:dispatchCard.hide' : 'common:dispatchCard.show');

  return (
    <div
      className={`mbot-dispatch-card${open ? ' mbot-dispatch-card--open' : ''}`}
      data-testid="cross-domain-dispatch-card"
    >
      <div className="mbot-dispatch-card__trigger-wrap">
        <button
          type="button"
          className="mbot-dispatch-card__trigger"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="mbot-dispatch-card__lead">
            <CornerDownRight size={13} className="mbot-dispatch-card__icon" aria-hidden="true" />
            <span className="mbot-dispatch-card__label" title={label}>{label}</span>
          </span>
          <span className="mbot-dispatch-card__action">
            <span>{actionLabel}</span>
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </span>
        </button>
      </div>
      {open ? (
        <div className="mbot-dispatch-card__panel">
          {hasSourceMeta ? (
            <div className="mbot-dispatch-card__meta">
              {i18n.t('common:dispatchCard.source', { conversation: fromConversation, depth })}
            </div>
          ) : null}
          <div className="mbot-dispatch-card__body chat-content-text">{body}</div>
        </div>
      ) : null}
    </div>
  );
}
