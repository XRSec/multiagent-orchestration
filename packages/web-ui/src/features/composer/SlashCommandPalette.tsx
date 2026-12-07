/**
 * Purpose: Cindy-inspired keyboard- and pointer-navigable `/slash` command palette anchored above ComposerBar.
 * Context: Appears when the user types `/` at the start of the composer input; shares popover styling with MentionPicker.
 * Exports/Usage: Export SlashCommandPalette and SlashCommandPaletteProps from './SlashCommandPalette.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./composerModel.ts, ./composer.css.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { Badge } from '../../components/ui/index.ts';
import type { SlashCommandItem } from './composerModel.ts';
import './composer.css';

export interface SlashCommandPaletteProps {
  commands: readonly SlashCommandItem[];
  activeIndex: number;
  onSelect: (command: SlashCommandItem) => void;
  onHoverIndex: (index: number) => void;
  onDismiss?: () => void;
}

function useOutsidePointerDismiss(
  popoverRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  onDismiss?: () => void,
): void {
  useEffect(() => {
    if (!onDismiss || !enabled) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (popoverRef.current && target && !popoverRef.current.contains(target)) onDismiss();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [popoverRef, enabled, onDismiss]);
}

function SlashCommandRow({
  item,
  isActive,
  index,
  onSelect,
  onHoverIndex,
}: {
  item: SlashCommandItem;
  isActive: boolean;
  index: number;
  onSelect: (cmd: SlashCommandItem) => void;
  onHoverIndex: (idx: number) => void;
}) {
  const rowRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (isActive) rowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [isActive]);

  return (
    <button
      ref={rowRef}
      type="button"
      role="option"
      aria-selected={isActive}
      className={isActive ? 'mbot-mention-option mbot-mention-option--active' : 'mbot-mention-option'}
      onMouseDown={(event) => {
        event.preventDefault();
        onSelect(item);
      }}
      onMouseEnter={() => onHoverIndex(index)}
    >
      <span className="mbot-mention-option__main">
        <span className="mbot-mention-option__name" style={{ fontFamily: 'var(--font-mono)' }}>{item.label}</span>
        <span className="mbot-mention-option__id">{item.description}</span>
      </span>
      {item.badge ? <Badge tone="neutral" size="xs">{item.badge}</Badge> : null}
    </button>
  );
}

export function SlashCommandPalette({
  commands,
  activeIndex,
  onSelect,
  onHoverIndex,
  onDismiss,
}: SlashCommandPaletteProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  useOutsidePointerDismiss(popoverRef, commands.length > 0, onDismiss);
  if (commands.length === 0) return null;

  return (
    <div ref={popoverRef} className="mbot-mention-popover" role="listbox" aria-label="斜杠命令菜单" data-testid="slash-command-palette">
      {commands.map((item, idx) => (
        <SlashCommandRow
          key={item.id}
          item={item}
          isActive={idx === activeIndex}
          index={idx}
          onSelect={onSelect}
          onHoverIndex={onHoverIndex}
        />
      ))}
    </div>
  );
}
