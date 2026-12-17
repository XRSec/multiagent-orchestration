/**
 * Purpose: Compact accessible Portal sort menu popover shared by sidebar Partners and Group Chats headers.
 * Context: Provides role="menu" / role="menuitemradio" controls with Escape + outside-click dismissal and stopPropagation.
 * Exports/Usage: Export SectionSortMenu, SectionSortMenuProps, and SectionSortOption.
 * Prerequisites: React 19, react-dom, lucide-react, ./sectionSortMenu.css.
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowUpDown, Check } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import './sectionSortMenu.css';

export interface SectionSortOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export interface SectionSortMenuProps<T extends string> {
  readonly sectionLabel: string;
  readonly options: readonly SectionSortOption<T>[];
  readonly value: T;
  readonly defaultValue?: T;
  readonly onChange: (value: T) => void;
  readonly buttonClassName?: string;
  readonly testId?: string;
  readonly ariaLabel?: string;
}

interface FloatingPos {
  readonly top: number;
  readonly left: number;
}

function clampMenuPosition(rect: DOMRect, optionCount: number): FloatingPos {
  const width = 156;
  const estHeight = 36 + optionCount * 28;
  const maxLeft = Math.max(8, window.innerWidth - width - 8);
  const maxTop = Math.max(8, window.innerHeight - estHeight - 8);
  return {
    top: Math.min(maxTop, Math.max(8, rect.bottom + 4)),
    left: Math.min(maxLeft, Math.max(8, rect.right - width)),
  };
}

function useMenuDismiss(open: boolean, setOpen: (v: boolean) => void, refs: readonly RefObject<HTMLElement | null>[]): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent): void => {
      const target = ev.target as Node;
      if (refs.every((r) => !r.current?.contains(target))) setOpen(false);
    };
    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open, setOpen, refs]);
}

function SortMenuPortal<T extends string>(props: {
  readonly open: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly pos: FloatingPos;
  readonly sectionLabel: string;
  readonly options: readonly SectionSortOption<T>[];
  readonly value: T;
  readonly onSelect: (value: T) => void;
}) {
  const { t } = useTranslation('sidebar');
  if (!props.open || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={props.menuRef}
      role="menu"
      aria-label={t('sectionSort.menuAria', { section: props.sectionLabel })}
      className="mbot-section-sort-popover"
      style={{ top: `${props.pos.top}px`, left: `${props.pos.left}px` }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="mbot-section-sort-popover__header">{t('sectionSort.menuHeader', { section: props.sectionLabel })}</div>
      {props.options.map((opt) => {
        const checked = opt.value === props.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            className="mbot-section-sort-item"
            onClick={(e) => {
              e.stopPropagation();
              props.onSelect(opt.value);
            }}
          >
            <span className="mbot-section-sort-item__check" aria-hidden="true">
              {checked ? <Check size={12} /> : null}
            </span>
            <span className="mbot-section-sort-item__text">{opt.label}</span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

function buildSortTriggerMeta<T extends string>(props: SectionSortMenuProps<T>, open: boolean) {
  const activeLabel = props.options.find((opt) => opt.value === props.value)?.label ?? props.value;
  const isCustom = props.defaultValue !== undefined && props.value !== props.defaultValue;
  const btnClass = [
    props.buttonClassName,
    'mbot-section-sort-btn',
    open ? 'mbot-section-sort-btn--open' : '',
    isCustom ? 'mbot-section-sort-btn--custom' : '',
  ].filter(Boolean).join(' ');
  return { activeLabel, isCustom, btnClass, ariaLabel: props.ariaLabel ?? i18n.t('sidebar:sectionSort.triggerAria', { section: props.sectionLabel, label: activeLabel }) };
}

export function SectionSortMenu<T extends string>(props: SectionSortMenuProps<T>) {
  const { t } = useTranslation('sidebar');
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<FloatingPos>({ top: 48, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuDismiss(open, setOpen, [btnRef, menuRef]);

  const meta = buildSortTriggerMeta(props, open);
  const handleToggle = (ev: ReactMouseEvent<HTMLButtonElement>): void => {
    ev.stopPropagation();
    if (!open && btnRef.current) setPos(clampMenuPosition(btnRef.current.getBoundingClientRect(), props.options.length));
    setOpen((v) => !v);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={meta.btnClass}
        aria-label={meta.ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('sectionSort.triggerTitle', { label: meta.activeLabel })}
        data-testid={props.testId}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={handleToggle}
      >
        <ArrowUpDown size={12} strokeWidth={1.8} aria-hidden="true" />
        {meta.isCustom ? <span className="mbot-section-sort-btn__dot" aria-hidden="true" /> : null}
      </button>
      <SortMenuPortal
        open={open} menuRef={menuRef} pos={pos} sectionLabel={props.sectionLabel}
        options={props.options} value={props.value}
        onSelect={(next) => { props.onChange(next); setOpen(false); }}
      />
    </>
  );
}
