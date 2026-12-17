/**
 * Purpose: True Cindy centered NewCollaborationHome implementing new-task-home.md §15.15 golden vertical ratio.
 * Context: Rendered in main chat workspace when activeConversationId === null; zero promo/subscription cards (§1.1).
 * Exports/Usage: Export NewCollaborationHome and NewCollaborationHomeProps from './NewCollaborationHome.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ./HeroComposer.tsx, ./RecentLocalSessionsStrip.tsx, ./useHeroComposerState.ts.
 */
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Folder, PanelLeftOpen, Sparkles, Users } from 'lucide-react';
import '../../i18n/index.ts';
import { Tooltip } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  ProjectAvatar,
  ProjectEditorDialog,
  projectStore,
  resolveEffectiveProjectIcon,
  useProjectStore,
} from '../projects/index.ts';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { useSidebarPeekContext } from '../sidebar/useSidebarPeek.ts';
import { HeroBranchWorktreeCapsule } from './HeroBranchWorktreeCapsule.tsx';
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
  const { t } = useTranslation('home');
  return (
    <div className="mbot-home-starters" role="list" aria-label={t('page.starterListAria')}>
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

function WorkspacePickerButton({
  cwd,
  cwdBasename,
  matchedProject,
  isOpen,
  onToggle,
}: {
  cwd: string;
  cwdBasename: string;
  matchedProject: ReturnType<typeof useHeroComposerState>['worktree']['matchedProject'];
  isOpen: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation('home');
  const displayName = matchedProject ? matchedProject.name : cwdBasename;
  return (
    <Tooltip content={cwd} side="top">
      <button
        type="button"
        className={isOpen ? 'mbot-home-cwd-btn mbot-home-cwd-btn--open' : 'mbot-home-cwd-btn'}
        aria-expanded={isOpen}
        aria-label={t('page.workspaceButtonAria', { name: displayName })}
        data-testid="hero-workspace-picker-btn"
        onClick={onToggle}
      >
        {matchedProject ? (
          <ProjectAvatar
            icon={resolveEffectiveProjectIcon(matchedProject)}
            name={matchedProject.name}
            seed={matchedProject.rootPath}
            size="xs"
          />
        ) : (
          <Folder size={13} aria-hidden="true" />
        )}
        <span className="mbot-home-cwd-btn__name">{displayName}</span>
        <ChevronDown size={12} className="mbot-home-cwd-btn__caret" aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

function ComposerTopWorkspaceBar({
  controller,
  onOpenCreateProject,
}: {
  controller: ReturnType<typeof useHeroComposerState>;
  onOpenCreateProject: () => void;
}) {
  const { workspace, worktree, activePopover, togglePopover, closePopover } = controller;
  const projects = useProjectStore((s) => s.projects);
  const slotRef = useRef<HTMLDivElement | null>(null);
  useDismissiblePopover(activePopover === 'workspace' ? 'workspace' : null, slotRef, closePopover);
  const isOpen = activePopover === 'workspace';

  return (
    <div className="mbot-home-composer-bar">
      <div ref={slotRef} className="mbot-home-cwd-slot">
        <WorkspacePickerButton
          cwd={workspace.cwd}
          cwdBasename={workspace.cwdBasename}
          matchedProject={worktree.matchedProject}
          isOpen={isOpen}
          onToggle={() => togglePopover('workspace')}
        />
        {isOpen ? (
          <WorkspacePopover
            placement="bottom-right"
            options={workspace.options}
            projects={projects}
            activeCwd={workspace.cwd}
            hiddenCount={workspace.hiddenCount}
            onSelectCwd={(nextCwd) => { workspace.selectCwd(nextCwd); closePopover(); }}
            onAddCustomCwd={(nextCwd) => { workspace.addCustomCwd(nextCwd); closePopover(); }}
            onRemoveCwd={workspace.removeCwd}
            onRestoreHidden={workspace.restoreHiddenCwds}
            onCreateProject={() => { closePopover(); onOpenCreateProject(); }}
            onEditProject={(proj) => { closePopover(); projectStore.openEditModal(proj); }}
          />
        ) : null}
      </div>
      <HeroBranchWorktreeCapsule
        worktree={worktree}
        isOpen={activePopover === 'worktree'}
        onToggle={() => togglePopover('worktree')}
        onClose={closePopover}
      />
    </div>
  );
}

function HomeDesktopTopbar() {
  const { t } = useTranslation('home');
  const { isMobile } = useMobileNav();
  const peek = useSidebarPeekContext();
  const storeCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const sidebarCollapsed = peek.hasProvider ? peek.effectiveCollapsed : storeCollapsed;
  if (isMobile) return null;
  return (
    <div className="mbot-home-desktop-topbar" data-tauri-drag-region="" data-testid="home-desktop-topbar">
      {sidebarCollapsed ? (
        <button
          type="button"
          className="mbot-header-bare-btn mbot-header-expand-btn"
          aria-label={t('page.expandSidebarAria')}
          title={t('page.expandSidebarAria')}
          data-testid="sidebar-expand-btn"
          onMouseEnter={peek.openPeek}
          onMouseLeave={peek.scheduleClosePeek}
          onClick={peek.expandSidebar}
        >
          <PanelLeftOpen size={16} strokeWidth={1.85} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function NewCollaborationHome({ className }: NewCollaborationHomeProps) {
  const { t } = useTranslation('home');
  const controller = useHeroComposerState();
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const suggestions = useMemo(
    () => buildStarterSuggestions(controller.selection.selectablePartners),
    [controller.selection.selectablePartners, t],
  );
  const rootClass = className ? `mbot-home ${className}` : 'mbot-home';

  return (
    <div className={rootClass} data-testid="new-collaboration-home">
      <HomeDesktopTopbar />
      <div className="mbot-home__surface">
        <div className="mbot-home__column">
          <header className="mbot-home__header">
            <h1 className="mbot-home__title">{t('page.title')}</h1>
            <p className="mbot-home__subtitle">{t('page.subtitle')}</p>
          </header>

          <div className="mbot-home__composer-stack">
            <ComposerTopWorkspaceBar controller={controller} onOpenCreateProject={() => setCreateProjectOpen(true)} />
            <HeroComposer controller={controller} />
          </div>

          <StarterSuggestionRow
            suggestions={suggestions}
            onSelect={controller.applySuggestion}
          />

          <RecentLocalSessionsStrip />
        </div>
      </div>
      <ProjectEditorDialog
        open={createProjectOpen}
        mode="create"
        onClose={() => setCreateProjectOpen(false)}
        onSaved={(proj) => {
          controller.workspace.addCustomCwd(proj.rootPath);
          setCreateProjectOpen(false);
        }}
      />
    </div>
  );
}
