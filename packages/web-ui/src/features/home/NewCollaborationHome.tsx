/**
 * Purpose: True Cindy centered NewCollaborationHome implementing new-task-home.md §15.15 golden vertical ratio.
 * Context: Rendered in main chat workspace when activeConversationId === null; zero promo/subscription cards (§1.1).
 * Exports/Usage: Export NewCollaborationHome and NewCollaborationHomeProps from './NewCollaborationHome.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ./HeroComposer.tsx, ./RecentLocalSessionsStrip.tsx, ./useHeroComposerState.ts.
 */
import { useMemo, useRef } from 'react';
import { ChevronDown, Folder, Sparkles, Users } from 'lucide-react';
import { Tooltip } from '../../components/ui/index.ts';
import { HeroComposer } from './HeroComposer.tsx';
import { WorkspacePopover, useDismissiblePopover } from './HeroToolbarPopovers.tsx';
import { RecentLocalSessionsStrip } from './RecentLocalSessionsStrip.tsx';
import { buildStarterSuggestions, type StarterSuggestion } from './homeModel.ts';
import { useHeroComposerState } from './useHeroComposerState.ts';
import './home.css';

export interface NewCollaborationHomeProps {
  className?: string;
}

function StarterSuggestionRow({
  suggestions,
  onSelect,
}: {
  suggestions: readonly StarterSuggestion[];
  onSelect: (suggestion: StarterSuggestion) => void;
}) {
  return (
    <div className="mbot-home-starters" role="list" aria-label="协作启动模板">
      {suggestions.map((item) => (
        <button
          key={item.id}
          type="button"
          role="listitem"
          className="mbot-home-starter-chip"
          onClick={() => onSelect(item)}
        >
          {item.presetMode === 'group' ? (
            <Users size={12} className="mbot-home-starter-chip__icon" aria-hidden="true" />
          ) : (
            <Sparkles size={12} className="mbot-home-starter-chip__icon" aria-hidden="true" />
          )}
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}

function ComposerTopWorkspaceBar({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const { workspace, activePopover, togglePopover, closePopover } = controller;
  const slotRef = useRef<HTMLDivElement | null>(null);
  useDismissiblePopover(activePopover === 'workspace' ? 'workspace' : null, slotRef, closePopover);
  const isOpen = activePopover === 'workspace';

  return (
    <div className="mbot-home-composer-bar">
      <div ref={slotRef} className="mbot-home-cwd-slot">
        <Tooltip content={workspace.cwd} side="top">
          <button
            type="button"
            className={isOpen ? 'mbot-home-cwd-btn mbot-home-cwd-btn--open' : 'mbot-home-cwd-btn'}
            aria-expanded={isOpen}
            aria-label={`工作目录 ${workspace.cwdBasename}`}
            onClick={() => togglePopover('workspace')}
          >
            <Folder size={13} aria-hidden="true" />
            <span className="mbot-home-cwd-btn__name">{workspace.cwdBasename}</span>
            <ChevronDown size={12} className="mbot-home-cwd-btn__caret" aria-hidden="true" />
          </button>
        </Tooltip>
        {isOpen ? (
          <WorkspacePopover
            placement="bottom-right"
            options={workspace.options}
            activeCwd={workspace.cwd}
            onSelectCwd={(nextCwd) => { workspace.selectCwd(nextCwd); closePopover(); }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function NewCollaborationHome({ className }: NewCollaborationHomeProps) {
  const controller = useHeroComposerState();
  const suggestions = useMemo(
    () => buildStarterSuggestions(controller.selection.selectablePartners),
    [controller.selection.selectablePartners],
  );
  const rootClass = className ? `mbot-home ${className}` : 'mbot-home';

  return (
    <div className={rootClass} data-testid="new-collaboration-home">
      <div className="mbot-home__surface">
        <div className="mbot-home__column">
          <header className="mbot-home__header">
            <h1 className="mbot-home__title">开始新的多智能体协作</h1>
            <p className="mbot-home__subtitle">
              支持单伙伴直连深聊，或组建多智能体群聊通过 @ 点名在本地工作区协同编排
            </p>
          </header>

          <div className="mbot-home__composer-stack">
            <ComposerTopWorkspaceBar controller={controller} />
            <HeroComposer controller={controller} />
          </div>

          <StarterSuggestionRow
            suggestions={suggestions}
            onSelect={controller.applySuggestion}
          />

          <RecentLocalSessionsStrip />
        </div>
      </div>
    </div>
  );
}
