/**
 * Purpose: Cindy-inspired keyboard- and pointer-navigable grouped `/slash` command & skill palette anchored above ComposerBar / HeroComposer.
 * Context: Appears when the user types `/` at input start (commands + skills) or inline after whitespace (skills); shares popover geometry with MentionPicker.
 * Exports/Usage: Export SlashCommandPalette and SlashCommandPaletteProps from './SlashCommandPalette.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../types/index.ts, ./composerModel.ts, ./composerSkills.ts, ./composer.css, ./slashPalette.css.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import type { DiscoveredSkillSource, DiscoveredSkillSummary } from '../../types/index.ts';
import type { SlashCommandItem } from './composerModel.ts';
import { formatSkillSourceBadge } from './composerSkills.ts';
import './composer.css';
import './slashPalette.css';

export interface SlashCommandPaletteProps {
  commands: readonly SlashCommandItem[];
  skills?: readonly DiscoveredSkillSummary[];
  activeIndex: number;
  onSelect?: (command: SlashCommandItem) => void;
  onSelectSkill?: (skill: DiscoveredSkillSummary) => void;
  onHoverIndex: (index: number) => void;
  onDismiss?: () => void;
}

const SKILL_SOURCE_TONE: Record<DiscoveredSkillSource, BadgeTone> = {
  'gemini-native': 'thinking',
  workspace: 'info',
  mbot: 'ok',
  'bot-pool': 'info',
  partner: 'neutral',
};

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
  onSelect?: (cmd: SlashCommandItem) => void;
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
        onSelect?.(item);
      }}
      onMouseEnter={() => onHoverIndex(index)}
    >
      <span className="mbot-mention-option__main">
        <span className="mbot-mention-option__name" style={{ fontFamily: 'var(--font-mono)' }}>{item.label}</span>
        <span className="mbot-slash-skill-desc">{item.description}</span>
      </span>
      {item.badge ? <Badge tone="neutral" size="xs" className="mbot-slash-skill-badge">{item.badge}</Badge> : null}
    </button>
  );
}

function SlashSkillRow({
  skill,
  isActive,
  index,
  onSelectSkill,
  onHoverIndex,
}: {
  skill: DiscoveredSkillSummary;
  isActive: boolean;
  index: number;
  onSelectSkill?: (skill: DiscoveredSkillSummary) => void;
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
        onSelectSkill?.(skill);
      }}
      onMouseEnter={() => onHoverIndex(index)}
    >
      <span className="mbot-mention-option__main">
        <span className="mbot-mention-option__name mbot-slash-skill-id">/{skill.id}</span>
        <span className="mbot-slash-skill-desc">{skill.description || skill.name}</span>
      </span>
      <Badge tone={SKILL_SOURCE_TONE[skill.source]} size="xs" className="mbot-slash-skill-badge">
        {formatSkillSourceBadge(skill.source)}
      </Badge>
    </button>
  );
}

export function SlashCommandPalette({
  commands,
  skills = [],
  activeIndex,
  onSelect,
  onSelectSkill,
  onHoverIndex,
  onDismiss,
}: SlashCommandPaletteProps) {
  const { t } = useTranslation('composer');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const totalCount = commands.length + skills.length;
  useOutsidePointerDismiss(popoverRef, totalCount > 0, onDismiss);
  if (totalCount === 0) return null;

  return (
    <div ref={popoverRef} className="mbot-mention-popover mbot-slash-palette" role="listbox" aria-label={t('slashPalette.listAria')} data-testid="slash-command-palette">
      {commands.length > 0 ? <div className="mbot-slash-group-label" role="presentation">{t('slashPalette.commandsGroup')}</div> : null}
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
      {skills.length > 0 ? <div className="mbot-slash-group-label" role="presentation">{t('slashPalette.skillsGroup')}</div> : null}
      {skills.map((skill, sIdx) => {
        const flatIndex = commands.length + sIdx;
        return (
          <SlashSkillRow
            key={`skill:${skill.source}:${skill.id}:${skill.sourceDir}`}
            skill={skill}
            isActive={flatIndex === activeIndex}
            index={flatIndex}
            onSelectSkill={onSelectSkill}
            onHoverIndex={onHoverIndex}
          />
        );
      })}
    </div>
  );
}
