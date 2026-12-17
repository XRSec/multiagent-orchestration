/**
 * Purpose: Cindy two-state in-place inline search row for SidebarTopNav.
 * Context: Reserves 1px transparent border at rest so the 15px Search icon never shifts horizontally when expanding.
 * Exports/Usage: Export SidebarInlineSearch and SidebarInlineSearchProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebar.css.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import '../../i18n/index.ts';
import { Tooltip } from '../../components/ui/index.ts';

export interface SidebarInlineSearchProps {
  query: string;
  onQueryChange: (nextQuery: string) => void;
  openSignal?: number;
}

interface ExpandedSearchInputProps {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (next: string) => void;
  onClearAndCollapse: () => void;
}

function ExpandedSearchInput(props: ExpandedSearchInputProps) {
  const { t } = useTranslation('sidebar');
  const handleKeyDown = (ev: KeyboardEvent<HTMLInputElement>): void => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (props.query.length > 0) props.onQueryChange('');
    props.onClearAndCollapse();
    props.inputRef.current?.blur();
  };

  return (
    <>
      <input
        ref={props.inputRef}
        type="text"
        value={props.query}
        onChange={(e) => props.onQueryChange(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t('inlineSearch.placeholder')}
        aria-label={t('inlineSearch.ariaLabel')}
        className="mbot-inline-search__input"
      />
      {props.query.length > 0 ? (
        <Tooltip content={t('inlineSearch.clearTooltip')} side="bottom">
          <button
            type="button"
            aria-label={t('inlineSearch.clearAria')}
            className="mbot-inline-search__clear"
            onClick={(ev) => {
              props.onQueryChange('');
              props.onClearAndCollapse();
              ev.currentTarget.blur();
            }}
          >
            <X size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </Tooltip>
      ) : null}
    </>
  );
}

export function SidebarInlineSearch({ query, onQueryChange, openSignal = 0 }: SidebarInlineSearchProps) {
  const { t } = useTranslation('sidebar');
  const inputRef = useRef<HTMLInputElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [forceOpen, setForceOpen] = useState(false);
  const expanded = hovered || focusWithin || forceOpen || query.length > 0;

  useEffect(() => {
    if (!openSignal) return;
    setForceOpen(true);
    const timer = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(timer);
  }, [openSignal]);

  const activate = (): void => {
    setForceOpen(true);
    window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
  };

  return (
    <div
      data-sidebar-inline-search
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocusWithin(true)}
      onBlurCapture={(ev) => {
        if (ev.currentTarget.contains(ev.relatedTarget as Node | null)) return;
        setFocusWithin(false);
        setForceOpen(false);
      }}
      className={`mbot-inline-search${expanded ? ' mbot-inline-search--expanded' : ''}`}
    >
      <Search size={15} strokeWidth={1.8} className="mbot-inline-search__icon" aria-hidden="true" />
      {expanded ? (
        <ExpandedSearchInput
          inputRef={inputRef}
          query={query}
          onQueryChange={onQueryChange}
          onClearAndCollapse={() => { setForceOpen(false); setHovered(false); }}
        />
      ) : (
        <button type="button" onClick={activate} onFocus={activate} aria-label={t('inlineSearch.ariaLabel')} className="mbot-inline-search__trigger">
          {t('inlineSearch.triggerText')}
        </button>
      )}
    </div>
  );
}
