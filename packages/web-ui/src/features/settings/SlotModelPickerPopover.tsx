/**
 * Purpose: Portal-based searchable & filterable model picker popover anchored to the right arrow of each Model Slot row.
 * Context: Replaces native <select> so users can search by name/ID, filter by family/enabled state, and click to select.
 * Exports/Usage: Export SlotModelPickerPopover and SlotModelPickerPopoverProps from './SlotModelPickerPopover.tsx'.
 * Prerequisites: React 19, react-dom, lucide-react, ./slotModelPickerModel.ts, ./slotModelPicker.css.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ClaudeProviderModelEntry } from '../../types/index.ts';
import {
  buildSlotFilterTabs,
  clampActiveModelIndex,
  filterSlotPickerModels,
  isSlotModelSelected,
  type SlotModelFilterId,
  type SlotModelFilterTab,
} from './slotModelPickerModel.ts';
import './slotModelPicker.css';

export interface SlotModelPickerPopoverProps {
  readonly roleLabel: string;
  readonly value: string;
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly onSelect: (modelId: string) => void;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
}

const POPOVER_WIDTH = 356;
const ESTIMATED_HEIGHT = 340;

function computePopoverCoords(triggerEl: HTMLElement | null): PopoverCoords {
  if (!triggerEl || typeof window === 'undefined') return { top: 80, left: 80 };
  const rect = triggerEl.getBoundingClientRect();
  const maxLeft = Math.max(12, window.innerWidth - POPOVER_WIDTH - 12);
  const left = Math.min(Math.max(12, rect.right - POPOVER_WIDTH), maxLeft);
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const top =
    spaceBelow < ESTIMATED_HEIGHT && rect.top > ESTIMATED_HEIGHT
      ? Math.max(12, rect.top - ESTIMATED_HEIGHT - 6)
      : rect.bottom + 6;
  return { top, left };
}

function useFloatingSlotPopover(
  open: boolean,
  triggerRef: RefObject<HTMLButtonElement | null>,
  popoverRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
): PopoverCoords {
  const [coords, setCoords] = useState<PopoverCoords>({ top: 80, left: 80 });

  useLayoutEffect(() => {
    if (!open) return;
    const sync = () => setCoords(computePopoverCoords(triggerRef.current));
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [open, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      const node = ev.target instanceof Node ? ev.target : null;
      if (node && (triggerRef.current?.contains(node) || popoverRef.current?.contains(node))) return;
      onClose();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); onClose(); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, triggerRef, popoverRef, onClose]);

  return coords;
}

function SlotPickerModelRow({
  entry,
  selected,
  focused,
  onFocusIndex,
  onPick,
}: {
  readonly entry: ClaudeProviderModelEntry;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly onFocusIndex: () => void;
  readonly onPick: () => void;
}) {
  const { t } = useTranslation('providers');
  const hasDistinctName = Boolean(entry.displayName && entry.displayName.trim() && entry.displayName.trim() !== entry.id);
  const title = hasDistinctName ? entry.displayName!.trim() : entry.id;
  const cls = [
    'mbot-slot-picker__item',
    selected ? 'mbot-slot-picker__item--selected' : '',
    focused ? 'mbot-slot-picker__item--focused' : '',
    !entry.enabled ? 'mbot-slot-picker__item--disabled' : '',
  ].filter(Boolean).join(' ');

  return (
    <button type="button" role="option" aria-selected={selected} className={cls} onMouseEnter={onFocusIndex} onClick={onPick}>
      <span className="mbot-slot-picker__item-main">
        <span className="mbot-slot-picker__item-title-row">
          <span className="mbot-slot-picker__item-name">{title}</span>
          {!entry.enabled ? <span className="mbot-slot-picker__item-off-tag">{t('claude.slots.picker.disabledTag')}</span> : null}
        </span>
        {hasDistinctName ? <code className="mbot-slot-picker__item-id">{entry.id}</code> : null}
      </span>
      {selected ? <Check size={14} className="mbot-slot-picker__check" aria-hidden="true" /> : null}
    </button>
  );
}

function SlotPickerSearchInput({
  roleLabel,
  query,
  inputRef,
  onQueryChange,
  onClear,
}: {
  readonly roleLabel: string;
  readonly query: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onQueryChange: (v: string) => void;
  readonly onClear: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-slot-picker__search-row">
      <Search size={13} className="mbot-slot-picker__search-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="mbot-slot-picker__search-input"
        value={query}
        placeholder={t('claude.slots.picker.searchPlaceholder', { roleLabel })}
        aria-label={t('claude.slots.picker.searchAria', { roleLabel })}
        onChange={(e) => onQueryChange(e.target.value)}
      />
      {query ? (
        <button type="button" className="mbot-slot-picker__clear-btn" aria-label={t('claude.slots.picker.clearSearchAria')} onClick={onClear}>
          <X size={11} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function SlotPickerFilterBar({
  filter,
  tabs,
  onSelectFilter,
}: {
  readonly filter: SlotModelFilterId;
  readonly tabs: readonly SlotModelFilterTab[];
  readonly onSelectFilter: (next: SlotModelFilterId) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-slot-picker__filters" role="tablist" aria-label={t('claude.slots.picker.filterTablistAria')}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={filter === tab.id}
          className={`mbot-slot-picker__filter-pill${filter === tab.id ? ' mbot-slot-picker__filter-pill--active' : ''}`}
          onClick={() => onSelectFilter(tab.id)}
        >
          <span>{tab.label}</span>
          <span className="mbot-slot-picker__filter-count">{tab.count}</span>
        </button>
      ))}
    </div>
  );
}

function SlotPickerPopoverBody(props: {
  readonly roleLabel: string;
  readonly value: string;
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly coords: PopoverCoords;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly onPick: (modelId: string) => void;
}) {
  const { t } = useTranslation('providers');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SlotModelFilterId>('all');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const tabs = useMemo(() => buildSlotFilterTabs(props.models), [props.models]);
  const filtered = useMemo(() => filterSlotPickerModels(props.models, query, filter), [props.models, query, filter]);
  const clampedIdx = clampActiveModelIndex(activeIdx, filtered.length);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' && filtered.length > 0) {
      e.preventDefault();
      setActiveIdx((prev) => (clampActiveModelIndex(prev, filtered.length) + 1) % filtered.length);
    } else if (e.key === 'ArrowUp' && filtered.length > 0) {
      e.preventDefault();
      setActiveIdx((prev) => (clampActiveModelIndex(prev, filtered.length) - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter' && clampedIdx >= 0 && filtered[clampedIdx]) {
      e.preventDefault();
      props.onPick(filtered[clampedIdx].id);
    }
  };

  return (
    <div ref={props.popoverRef} className="mbot-slot-picker-popover" role="dialog" aria-label={t('claude.slots.picker.dialogAria', { roleLabel: props.roleLabel })} style={{ top: `${props.coords.top}px`, left: `${props.coords.left}px` }} onKeyDown={handleKeyDown}>
      <SlotPickerSearchInput roleLabel={props.roleLabel} query={query} inputRef={inputRef} onQueryChange={(v) => { setQuery(v); setActiveIdx(0); }} onClear={() => { setQuery(''); setActiveIdx(0); inputRef.current?.focus(); }} />
      <SlotPickerFilterBar filter={filter} tabs={tabs} onSelectFilter={(next) => { setFilter(next); setActiveIdx(0); inputRef.current?.focus(); }} />
      <div className="mbot-slot-picker__list" role="listbox" aria-label={t('claude.slots.picker.listboxAria', { roleLabel: props.roleLabel })}>
        {filtered.length === 0 ? (
          <div className="mbot-slot-picker__empty">{t('claude.slots.picker.emptyMatch')}</div>
        ) : (
          filtered.map((entry, idx) => (
            <SlotPickerModelRow key={entry.id} entry={entry} selected={isSlotModelSelected(entry.id, props.value)} focused={idx === clampedIdx} onFocusIndex={() => setActiveIdx(idx)} onPick={() => props.onPick(entry.id)} />
          ))
        )}
      </div>
    </div>
  );
}

export function SlotModelPickerPopover(props: SlotModelPickerPopoverProps) {
  const { t } = useTranslation('providers');
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const disabled = props.models.length === 0;
  const closePopover = useCallback(() => setOpen(false), []);
  const coords = useFloatingSlotPopover(open, triggerRef, popoverRef, closePopover);

  const handlePick = (modelId: string) => {
    props.onSelect(modelId);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`mbot-slots-arrow-btn${open ? ' mbot-slots-arrow-btn--open' : ''}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('claude.slots.picker.triggerAria', { roleLabel: props.roleLabel })}
        title={disabled ? t('claude.slots.picker.triggerDisabledTitle') : t('claude.slots.picker.triggerTitle')}
        onClick={() => !disabled && setOpen((prev) => !prev)}
      >
        <ChevronDown size={14} className="mbot-slots-arrow-btn__icon" aria-hidden="true" />
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <SlotPickerPopoverBody roleLabel={props.roleLabel} value={props.value} models={props.models} coords={coords} popoverRef={popoverRef} onPick={handlePick} />,
            document.body,
          )
        : null}
    </>
  );
}
