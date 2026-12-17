/**
 * Purpose: Cindy Branch | Worktree capsule trigger, solid popover, and reactive Git/Worktree controller hook for NewCollaborationHome.
 * Context: Shown beside the Project selector whenever the selected workspace cwd is a Git repository; supports isolation toggle, base branch picker, and existing worktree 1-click entry.
 * Exports/Usage: Export HeroBranchWorktreeCapsule, useHeroWorktreeController, and HeroWorktreeController.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ../projects/index.ts, ./heroWorktreeModel.ts, ./homeWorktreeCapsule.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, GitBranch } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import {
  getProjectGitStatus,
  type LinkedWorktreeStatusEntry,
  type ProjectGitStatusResult,
  type ProjectSummary,
} from '../../api/projectsClient.ts';
import { Badge, Switch } from '../../components/ui/index.ts';
import { normalizeProjectPath, projectStore, useProjectStore } from '../projects/index.ts';
import { useDismissiblePopover } from './HeroToolbarPopovers.tsx';
import {
  isGenericWorkspaceCwd,
  listSelectableExistingWorktrees,
  matchProjectForWorkspaceCwd,
  readHeroWorktreeEnabledPref,
  resolveDefaultSourceBranch,
  resolveWorktreePrefKey,
  writeHeroWorktreeEnabledPref,
} from './heroWorktreeModel.ts';
import './homeWorktreeCapsule.css';

export interface HeroWorktreeController {
  readonly matchedProject: ProjectSummary | null;
  readonly gitStatus: ProjectGitStatusResult | null;
  readonly isolateWithWorktree: boolean;
  readonly sourceBranch: string | null;
  readonly selectedWorktree: LinkedWorktreeStatusEntry | null;
  readonly toggleIsolateWithWorktree: (next: boolean) => void;
  readonly setSourceBranch: (branch: string) => void;
  readonly selectExistingWorktree: (worktreePath: string | null) => void;
}

export interface HeroBranchWorktreeCapsuleProps {
  readonly worktree: HeroWorktreeController;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
}

function useProjectGitStatusProbe(cwd: string, daemonBaseUrl: string): ProjectGitStatusResult | null {
  const [gitStatus, setGitStatus] = useState<ProjectGitStatusResult | null>(null);
  const projectLoaded = useProjectStore((s) => s.loaded);
  const projectLoading = useProjectStore((s) => s.loading);
  useEffect(() => {
    if (!projectLoaded && !projectLoading) void projectStore.refreshProjects();
  }, [projectLoaded, projectLoading]);
  useEffect(() => {
    if (isGenericWorkspaceCwd(cwd)) { setGitStatus(null); return; }
    const ac = new AbortController();
    void getProjectGitStatus(cwd, { baseUrl: daemonBaseUrl, signal: ac.signal })
      .then((res) => { if (!ac.signal.aborted) setGitStatus(res); })
      .catch(() => { if (!ac.signal.aborted) setGitStatus(null); });
    return () => ac.abort();
  }, [cwd, daemonBaseUrl]);
  return gitStatus;
}

function findSelectedLinkedWorktree(
  gitStatus: ProjectGitStatusResult | null,
  selectedWorktreePath: string | null,
): LinkedWorktreeStatusEntry | null {
  if (!selectedWorktreePath) return null;
  const norm = normalizeProjectPath(selectedWorktreePath);
  return listSelectableExistingWorktrees(gitStatus).find((w) => normalizeProjectPath(w.path) === norm) ?? null;
}

function resolveNextSelectedWorktreePath(prev: string | null, nextPath: string | null): string | null {
  if (!nextPath) return null;
  const norm = normalizeProjectPath(nextPath);
  return prev && normalizeProjectPath(prev) === norm ? null : nextPath;
}

export function useHeroWorktreeController(params: {
  readonly cwd: string;
  readonly daemonBaseUrl: string;
}): HeroWorktreeController {
  const { cwd, daemonBaseUrl } = params;
  const projects = useProjectStore((s) => s.projects);
  const gitStatus = useProjectGitStatusProbe(cwd, daemonBaseUrl);
  const [sourceBranchOverride, setSourceBranchOverride] = useState<string | null>(null);
  const [selectedWorktreePath, setSelectedWorktreePath] = useState<string | null>(null);
  const [isolatePrefOverride, setIsolatePrefOverride] = useState<boolean | null>(null);

  useEffect(() => { setSourceBranchOverride(null); setSelectedWorktreePath(null); }, [cwd, daemonBaseUrl]);

  const matchedProject = useMemo(() => matchProjectForWorkspaceCwd(cwd, projects), [cwd, projects]);
  const repoKey = useMemo(() => resolveWorktreePrefKey(cwd, matchedProject, gitStatus?.repoRoot), [cwd, matchedProject, gitStatus?.repoRoot]);
  useEffect(() => { setIsolatePrefOverride(null); }, [repoKey]);

  const isolateWithWorktree = isolatePrefOverride ?? readHeroWorktreeEnabledPref(repoKey, Boolean(matchedProject?.worktreeEnabled));
  const toggleIsolateWithWorktree = useCallback((next: boolean) => {
    setIsolatePrefOverride(next);
    writeHeroWorktreeEnabledPref(repoKey, next);
    if (next) setSelectedWorktreePath(null);
  }, [repoKey]);

  const selectExistingWorktree = useCallback((worktreePath: string | null) => {
    setSelectedWorktreePath((prev) => resolveNextSelectedWorktreePath(prev, worktreePath));
  }, []);

  const selectedWorktree = useMemo(
    () => findSelectedLinkedWorktree(gitStatus, selectedWorktreePath),
    [gitStatus, selectedWorktreePath],
  );
  const sourceBranch = useMemo(
    () => (sourceBranchOverride && gitStatus?.branches.includes(sourceBranchOverride)
      ? sourceBranchOverride
      : resolveDefaultSourceBranch(gitStatus, matchedProject)),
    [sourceBranchOverride, gitStatus, matchedProject],
  );

  return {
    matchedProject, gitStatus, isolateWithWorktree, sourceBranch, selectedWorktree,
    toggleIsolateWithWorktree, setSourceBranch: setSourceBranchOverride, selectExistingWorktree,
  };
}

function WorktreeBranchPicker({
  branches,
  activeBranch,
  onSelectBranch,
}: {
  readonly branches: readonly string[];
  readonly activeBranch: string | null;
  readonly onSelectBranch: (branch: string) => void;
}) {
  const { t } = useTranslation('home');
  if (branches.length === 0) return null;
  return (
    <div className="mbot-home-wt-section" data-testid="hero-worktree-branch-section">
      <div className="mbot-home-wt-section__head">
        <span className="mbot-home-wt-section__label">{t('worktree.baseBranchLabel')}</span>
      </div>
      <div className="mbot-home-wt-list" role="listbox" aria-label={t('worktree.selectBaseBranchAria')}>
        {branches.map((branch) => {
          const isActive = branch === activeBranch;
          return (
            <button
              key={branch}
              type="button"
              role="option"
              aria-selected={isActive}
              className={isActive ? 'mbot-home-wt-item mbot-home-wt-item--active' : 'mbot-home-wt-item'}
              onClick={() => onSelectBranch(branch)}
            >
              <span className="mbot-home-wt-item__main">
                <GitBranch size={12} aria-hidden="true" />
                <span className="mbot-home-wt-item__name">{branch}</span>
              </span>
              {isActive ? <Check size={13} className="mbot-home-wt-item__check" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function formatWorktreeSessionStatus(entry: LinkedWorktreeStatusEntry): string {
  if (entry.activeSessionCount > 0) return i18n.t('home:worktree.statusRunning', { count: entry.activeSessionCount });
  if (entry.sessionCount > 0) return i18n.t('home:worktree.statusSessions', { count: entry.sessionCount });
  return i18n.t('home:worktree.statusIdle');
}

function ExistingWorktreeRow({
  wt,
  isSelected,
  onSelect,
}: {
  readonly wt: LinkedWorktreeStatusEntry;
  readonly isSelected: boolean;
  readonly onSelect: (path: string) => void;
}) {
  const { t } = useTranslation('home');
  const label = wt.branch || wt.name;
  return (
    <button
      type="button"
      role="option"
      aria-selected={isSelected}
      className={isSelected ? 'mbot-home-wt-item mbot-home-wt-item--active' : 'mbot-home-wt-item'}
      data-testid="hero-existing-worktree-item"
      onClick={() => onSelect(wt.path)}
    >
      <span className="mbot-home-wt-item__main">
        <GitBranch size={12} aria-hidden="true" />
        <span className="mbot-home-wt-item__name" title={wt.path}>{label}</span>
      </span>
      <span className="mbot-home-wt-item__meta">
        {wt.isDirty ? <span className="mbot-home-wt-btn__dirty" title={t('worktree.dirtyChangesTitle')} /> : null}
        <span>{formatWorktreeSessionStatus(wt)}</span>
        {isSelected ? <Check size={13} className="mbot-home-wt-item__check" aria-hidden="true" /> : null}
      </span>
    </button>
  );
}

function ExistingWorktreeList({
  worktrees,
  selectedWorktree,
  onSelectWorktree,
}: {
  readonly worktrees: readonly LinkedWorktreeStatusEntry[];
  readonly selectedWorktree: LinkedWorktreeStatusEntry | null;
  readonly onSelectWorktree: (path: string | null) => void;
}) {
  const { t } = useTranslation('home');
  if (worktrees.length === 0) return null;
  const selectedNorm = selectedWorktree ? normalizeProjectPath(selectedWorktree.path) : null;
  return (
    <div className="mbot-home-wt-section" data-testid="hero-existing-worktrees-section">
      <div className="mbot-home-wt-section__head">
        <span className="mbot-home-wt-section__label">{t('worktree.existingWorktreesLabel')}</span>
        {selectedWorktree ? (
          <button type="button" className="mbot-home-wt-clear-btn" onClick={() => onSelectWorktree(null)}>
            {t('worktree.clearSelection')}
          </button>
        ) : null}
      </div>
      <div className="mbot-home-wt-list" role="listbox" aria-label={t('worktree.existingWorktreesListAria')}>
        {worktrees.map((wt) => (
          <ExistingWorktreeRow
            key={wt.path}
            wt={wt}
            isSelected={Boolean(selectedNorm && normalizeProjectPath(wt.path) === selectedNorm)}
            onSelect={(p) => onSelectWorktree(p)}
          />
        ))}
      </div>
    </div>
  );
}

function WorktreeCapsulePopover({
  worktree,
  onClose,
}: {
  readonly worktree: HeroWorktreeController;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('home');
  const gitStatus = worktree.gitStatus;
  if (!gitStatus?.isGitRepo) return null;
  const existingWorktrees = listSelectableExistingWorktrees(gitStatus);
  const toggleActive = worktree.isolateWithWorktree && !worktree.selectedWorktree;
  return (
    <div className="mbot-home-wt-popover" role="dialog" aria-label={t('worktree.popoverAria')} data-testid="hero-worktree-popover">
      <div className="mbot-home-wt-popover__head">
        <span className="mbot-home-wt-popover__title">
          <GitBranch size={13} aria-hidden="true" />
          <span>{t('worktree.popoverTitle')}</span>
        </span>
        {gitStatus.dirtyFileCount > 0 ? <Badge tone="warn" size="xs" mono>{t('worktree.dirtyFilesBadge', { count: gitStatus.dirtyFileCount })}</Badge> : null}
      </div>
      <div className="mbot-home-wt-toggle-row">
        <div className="mbot-home-wt-toggle-row__text">
          <span className="mbot-home-wt-toggle-row__label">{t('worktree.isolateLabel')}</span>
          <span className="mbot-home-wt-toggle-row__hint">{t('worktree.isolateHint')}</span>
        </div>
        <Switch checked={toggleActive} ariaLabel={t('worktree.isolateLabel')} data-testid="hero-worktree-isolate-switch" onCheckedChange={worktree.toggleIsolateWithWorktree} />
      </div>
      {toggleActive ? (
        <WorktreeBranchPicker branches={gitStatus.branches} activeBranch={worktree.sourceBranch} onSelectBranch={(b) => { worktree.setSourceBranch(b); onClose(); }} />
      ) : null}
      <ExistingWorktreeList worktrees={existingWorktrees} selectedWorktree={worktree.selectedWorktree} onSelectWorktree={(p) => { worktree.selectExistingWorktree(p); if (p) onClose(); }} />
    </div>
  );
}

function resolveCapsuleDisplayState(
  worktree: HeroWorktreeController,
  gitStatus: ProjectGitStatusResult,
  isOpen: boolean,
) {
  const { selectedWorktree, isolateWithWorktree, sourceBranch } = worktree;
  const isIsolated = Boolean(selectedWorktree || isolateWithWorktree);
  const activeBranch = selectedWorktree?.branch || selectedWorktree?.name || sourceBranch || gitStatus.currentBranch || 'HEAD';
  const isDirty = selectedWorktree ? selectedWorktree.isDirty : gitStatus.dirtyFileCount > 0;
  const btnClass = [
    'mbot-home-wt-btn',
    isOpen ? 'mbot-home-wt-btn--open' : '',
    isIsolated ? 'mbot-home-wt-btn--isolated' : '',
  ].filter(Boolean).join(' ');
  return { isIsolated, activeBranch, isDirty, btnClass };
}

export function HeroBranchWorktreeCapsule({
  worktree,
  isOpen,
  onToggle,
  onClose,
}: HeroBranchWorktreeCapsuleProps) {
  const { t } = useTranslation('home');
  const slotRef = useRef<HTMLDivElement | null>(null);
  useDismissiblePopover(isOpen ? 'worktree' : null, slotRef, onClose);

  const gitStatus = worktree.gitStatus;
  if (!gitStatus?.isGitRepo) return null;
  const { isIsolated, activeBranch, isDirty, btnClass } = resolveCapsuleDisplayState(worktree, gitStatus, isOpen);

  return (
    <div ref={slotRef} className="mbot-home-wt-slot">
      <button
        type="button"
        className={btnClass}
        aria-expanded={isOpen}
        aria-label={t('worktree.capsuleAria', { branch: activeBranch })}
        data-testid="hero-worktree-capsule-btn"
        onClick={onToggle}
      >
        <GitBranch size={12} aria-hidden="true" />
        <span className="mbot-home-wt-btn__branch">{activeBranch}</span>
        {isIsolated ? <span className="mbot-home-wt-btn__badge">worktree</span> : null}
        {isDirty ? <span className="mbot-home-wt-btn__dirty" title={t('worktree.capsuleDirtyTitle')} aria-label={t('worktree.capsuleDirtyAria')} /> : null}
        <ChevronDown size={11} className="mbot-home-cwd-btn__caret" aria-hidden="true" />
      </button>
      {isOpen ? <WorktreeCapsulePopover worktree={worktree} onClose={onClose} /> : null}
    </div>
  );
}
