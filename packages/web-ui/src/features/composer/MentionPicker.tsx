/**
 * Purpose: Keyboard- and pointer-safe floating @mention partner picker anchored above composer surfaces.
 * Context: Reused across in-conversation ComposerBar and NewCollaborationHome HeroComposer.
 * Exports/Usage: Export MentionPicker and MentionPickerProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./composerModel.ts, ./composer.css.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/ui/index.ts';
import '../../i18n/index.ts';
import type { MentionCandidate } from './composerModel.ts';
import './composer.css';

export interface MentionPickerProps {
  candidates: readonly MentionCandidate[];
  activeIndex: number;
  onSelect: (candidate: MentionCandidate) => void;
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

function MentionOptionRow({
  candidate,
  isActive,
  index,
  onSelect,
  onHoverIndex,
}: {
  candidate: MentionCandidate;
  isActive: boolean;
  index: number;
  onSelect: (c: MentionCandidate) => void;
  onHoverIndex: (idx: number) => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={isActive}
      className={isActive ? 'mbot-mention-option mbot-mention-option--active' : 'mbot-mention-option'}
      onMouseDown={(event) => {
        event.preventDefault();
        onSelect(candidate);
      }}
      onMouseEnter={() => onHoverIndex(index)}
    >
      <span className="mbot-mention-option__main">
        <span className="mbot-mention-option__name">{candidate.label}</span>
        {!candidate.isAll ? <span className="mbot-mention-option__id">@{candidate.id}</span> : null}
      </span>
      {candidate.subtitle ? (
        <Badge tone={candidate.isAll ? 'info' : 'neutral'} size="xs">
          {candidate.subtitle}
        </Badge>
      ) : null}
    </button>
  );
}

export function MentionPicker({
  candidates,
  activeIndex,
  onSelect,
  onHoverIndex,
  onDismiss,
}: MentionPickerProps) {
  const { t } = useTranslation('composer');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  useOutsidePointerDismiss(popoverRef, candidates.length > 0, onDismiss);
  if (candidates.length === 0) return null;

  return (
    <div ref={popoverRef} className="mbot-mention-popover" role="listbox" aria-label={t('mentionPicker.listAria')}>
      {candidates.map((candidate, idx) => (
        <MentionOptionRow
          key={candidate.id}
          candidate={candidate}
          isActive={idx === activeIndex}
          index={idx}
          onSelect={onSelect}
          onHoverIndex={onHoverIndex}
        />
      ))}
    </div>
  );
}
