/**
 * Purpose: Escape- and outside-click-safe Hero toolbar popovers (Workspace, PermissionMode).
 * Context: Mounted inside HeroComposer & ComposerBar toolbars; enforces white-space: nowrap and <= 50 lines per function.
 * Exports/Usage: Export WorkspacePopover, PermissionModePopover, ActiveHeroPopover, and useDismissiblePopover.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./homeModel.ts, ./homePopovers.css.
 */
import { useEffect, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, FolderOpen, FolderPlus, Globe, RotateCcw, Settings2, ShieldAlert, Terminal, Trash2, type LucideIcon } from 'lucide-react';
import '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import type { PermissionMode } from '../../types/index.ts';
import { PERMISSION_MODE_META, PermissionModeOptionList, resolvePermissionModeSelection } from '../model-selector/index.ts';
import { ProjectAvatar, resolveEffectiveProjectIcon } from '../projects/index.ts';
import type { WorkspaceOption } from './homeModel.ts';
import { matchProjectForWorkspaceCwd } from './heroWorktreeModel.ts';
import './homePopovers.css';
import './homeWorktreeCapsule.css';

export type ActiveHeroPopover = 'add' | 'workspace' | 'permission' | 'worktree' | null;

export function useDismissiblePopover(
  activePopover: ActiveHeroPopover,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!activePopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [activePopover, containerRef, onClose]);
}

function WorkspaceRowActions({
  opt,
  matchedProject,
  onEditProject,
  onRemove,
}: {
  opt: WorkspaceOption;
  matchedProject: ProjectSummary | null;
  onEditProject?: (project: ProjectSummary) => void;
  onRemove?: (cwd: string) => void;
}) {
  const { t } = useTranslation('home');
  const canRemove = Boolean(onRemove && opt.cwd.trim() !== '.');
  return (
    <>
      {matchedProject && onEditProject ? (
        <button
          type="button"
          className="mbot-hero-cwd-row__gear"
          aria-label={t('popover.projectSettingsAria', { name: matchedProject.name })}
          title={t('popover.projectSettingsTitle', { name: matchedProject.name })}
          data-testid="hero-workspace-edit-project-btn"
          onClick={(e) => {
            e.stopPropagation();
            onEditProject(matchedProject);
          }}
        >
          <Settings2 size={13} aria-hidden="true" />
        </button>
      ) : null}
      {canRemove ? (
        <button
          type="button"
          className="mbot-hero-cwd-row__remove"
          aria-label={t('popover.removeFolderAria', { name: opt.basename })}
          title={t('popover.removeFolderTitle', { cwd: opt.cwd })}
          data-testid="hero-workspace-remove-btn"
          onClick={(e) => {
            e.stopPropagation();
            onRemove?.(opt.cwd);
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}

function WorkspaceOptionItem({
  opt,
  matchedProject,
  isCurrent,
  onSelect,
  onRemove,
  onEditProject,
}: {
  opt: WorkspaceOption;
  matchedProject: ProjectSummary | null;
  isCurrent: boolean;
  onSelect: (cwd: string) => void;
  onRemove?: (cwd: string) => void;
  onEditProject?: (project: ProjectSummary) => void;
}) {
  const rowClass = isCurrent ? 'mbot-hero-cwd-row mbot-hero-cwd-row--active' : 'mbot-hero-cwd-row';
  const displayName = matchedProject ? matchedProject.name : opt.basename;
  return (
    <div className={rowClass} data-testid="hero-workspace-option">
      <button
        type="button"
        className="mbot-hero-cwd-row__main"
        onClick={() => onSelect(opt.cwd)}
      >
        {matchedProject ? (
          <ProjectAvatar
            icon={resolveEffectiveProjectIcon(matchedProject)}
            name={matchedProject.name}
            seed={matchedProject.rootPath}
            size="xs"
          />
        ) : (
          <FolderOpen size={14} className="mbot-hero-cwd-option__icon" aria-hidden="true" />
        )}
        <span className="mbot-hero-cwd-option__body">
          <span className="mbot-hero-cwd-option__name">{displayName}</span>
          <span className="mbot-hero-cwd-option__path">{opt.cwd}</span>
        </span>
        {isCurrent ? <Check size={14} className="mbot-hero-cwd-option__check" aria-hidden="true" /> : null}
      </button>
      <WorkspaceRowActions
        opt={opt}
        matchedProject={matchedProject}
        onEditProject={onEditProject}
        onRemove={onRemove}
      />
    </div>
  );
}

interface WorkspacePopoverProps {
  options: readonly WorkspaceOption[];
  projects?: readonly ProjectSummary[];
  activeCwd: string;
  placement?: 'top-left' | 'bottom-right';
  hiddenCount?: number;
  onSelectCwd: (cwd: string) => void;
  onAddCustomCwd?: (cwd: string) => void;
  onRemoveCwd?: (cwd: string) => void;
  onRestoreHidden?: () => void;
  onCreateProject?: () => void;
  onEditProject?: (project: ProjectSummary) => void;
}

function WorkspacePopoverHeader({
  optionCount,
  hiddenCount,
  onRestoreHidden,
}: {
  optionCount: number;
  hiddenCount: number;
  onRestoreHidden?: () => void;
}) {
  const { t } = useTranslation('home');
  return (
    <div className="mbot-hero-popover__head">
      <span className="mbot-hero-popover__title">{t('popover.workspaceTitle')}</span>
      <div className="mbot-hero-popover__head-meta">
        {hiddenCount > 0 && onRestoreHidden ? (
          <button
            type="button"
            className="mbot-hero-popover__restore"
            data-testid="hero-workspace-restore-btn"
            onClick={onRestoreHidden}
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>{t('popover.restoreHidden', { count: hiddenCount })}</span>
          </button>
        ) : null}
        <Badge tone="neutral" size="xs" mono>{t('popover.optionCount', { count: optionCount })}</Badge>
      </div>
    </div>
  );
}

function WorkspacePopoverFooter({
  customPath, onChangeCustomPath, onApplyCustom, onCreateProject,
}: {
  customPath: string; onChangeCustomPath: (val: string) => void;
  onApplyCustom: () => void; onCreateProject?: () => void;
}) {
  const { t } = useTranslation('home');
  return (
    <>
      <div className="mbot-hero-popover__custom">
        <Input
          size="sm" value={customPath} placeholder={t('popover.customPathPlaceholder')} aria-label={t('popover.customPathAria')}
          onChange={(e) => onChangeCustomPath(e.target.value)}
          onKeyDown={(e) => (e.key === 'Enter' ? (e.preventDefault(), onApplyCustom()) : undefined)}
        />
        <Button variant="secondary" size="sm" disabled={!customPath.trim()} onClick={onApplyCustom}>{t('popover.applyCustomPath')}</Button>
      </div>
      {onCreateProject ? (
        <Button variant="secondary" size="sm" data-testid="hero-workspace-new-project-btn" onClick={onCreateProject}>
          <FolderPlus size={13} aria-hidden="true" />
          <span>{t('popover.newProjectBtn')}</span>
        </Button>
      ) : null}
    </>
  );
}

export function WorkspacePopover(props: WorkspacePopoverProps) {
  const { t } = useTranslation('home');
  const { options, activeCwd, placement = 'top-left', hiddenCount = 0 } = props;
  const [customPath, setCustomPath] = useState('');
  const applyCustom = () => {
    const trimmed = customPath.trim();
    if (!trimmed) return;
    (props.onAddCustomCwd ?? props.onSelectCwd)(trimmed);
    setCustomPath('');
  };
  const popoverClass = placement === 'bottom-right'
    ? 'mbot-hero-popover mbot-hero-popover--wide mbot-hero-popover--bottom-right'
    : 'mbot-hero-popover mbot-hero-popover--wide';

  return (
    <div className={popoverClass} role="dialog" aria-label={t('popover.workspaceDialogAria')}>
      <WorkspacePopoverHeader optionCount={options.length} hiddenCount={hiddenCount} onRestoreHidden={props.onRestoreHidden} />
      <div className="mbot-hero-popover__list">
        {options.map((opt) => (
          <WorkspaceOptionItem
            key={opt.cwd}
            opt={opt}
            matchedProject={props.projects ? matchProjectForWorkspaceCwd(opt.cwd, props.projects) : null}
            isCurrent={opt.cwd === activeCwd}
            onSelect={props.onSelectCwd}
            onRemove={props.onRemoveCwd}
            onEditProject={props.onEditProject}
          />
        ))}
      </div>
      <WorkspacePopoverFooter
        customPath={customPath} onChangeCustomPath={setCustomPath}
        onApplyCustom={applyCustom} onCreateProject={props.onCreateProject}
      />
    </div>
  );
}

const FULL_ACCESS_ITEMS: ReadonlyArray<{
  icon: LucideIcon;
  titleKey: 'popover.fullAccess.outsideFilesTitle' | 'popover.fullAccess.terminalNetTitle' | 'popover.fullAccess.externalFetchTitle';
  descKey: 'popover.fullAccess.outsideFilesDesc' | 'popover.fullAccess.terminalNetDesc' | 'popover.fullAccess.externalFetchDesc';
}> = [
  { icon: FolderOpen, titleKey: 'popover.fullAccess.outsideFilesTitle', descKey: 'popover.fullAccess.outsideFilesDesc' },
  { icon: Terminal, titleKey: 'popover.fullAccess.terminalNetTitle', descKey: 'popover.fullAccess.terminalNetDesc' },
  { icon: Globe, titleKey: 'popover.fullAccess.externalFetchTitle', descKey: 'popover.fullAccess.externalFetchDesc' },
];

function FullAccessConfirmView({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation(['home', 'common']);
  return (
    <div className="mbot-hero-popover mbot-hero-popover--wide" role="dialog" aria-label={t('home:popover.fullAccess.dialogAria')}>
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title mbot-perm-confirm__title">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t('home:popover.fullAccess.title')}</span>
        </span>
      </div>
      <div className="mbot-perm-confirm__list">
        {FULL_ACCESS_ITEMS.map(({ icon: Icon, titleKey, descKey }) => (
          <div key={titleKey} className="mbot-perm-confirm__item">
            <Icon size={15} className="mbot-perm-confirm__icon" aria-hidden="true" />
            <div className="mbot-perm-confirm__text">
              <div className="mbot-perm-confirm__item-title">{t(`home:${titleKey}`)}</div>
              <div className="mbot-perm-confirm__item-desc">{t(`home:${descKey}`)}</div>
            </div>
          </div>
        ))}
      </div>
      <p className="mbot-perm-confirm__note">{t('home:popover.fullAccess.note')}</p>
      <div className="mbot-perm-confirm__actions">
        <Button variant="ghost" size="sm" onClick={onCancel}>{t('common:cancel')}</Button>
        <Button variant="cta" size="sm" onClick={onConfirm}>{t('home:popover.fullAccess.confirmBtn')}</Button>
      </div>
    </div>
  );
}

export function PermissionModePopover({
  value,
  onSelect,
}: {
  value: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
}) {
  const { t } = useTranslation('home');
  const [confirmingBypass, setConfirmingBypass] = useState(false);

  if (confirmingBypass) {
    return (
      <FullAccessConfirmView
        onCancel={() => setConfirmingBypass(false)}
        onConfirm={() => { setConfirmingBypass(false); onSelect('bypass'); }}
      />
    );
  }

  return (
    <div className="mbot-hero-popover mbot-hero-popover--wide" role="dialog" aria-label={t('popover.permissionDialogAria')}>
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title">{t('popover.permissionTitle')}</span>
        <Badge tone={value === 'bypass' ? 'warn' : 'neutral'} size="xs">{PERMISSION_MODE_META[value].short}</Badge>
      </div>
      <div className="mbot-hero-popover__list">
        <PermissionModeOptionList
          value={value}
          ariaLabel={t('popover.permissionDialogAria')}
          onSelectMode={(mode) => {
            const res = resolvePermissionModeSelection(value, mode);
            if (res.needsFullAccessConfirm) setConfirmingBypass(true);
            else if (res.appliedMode) onSelect(res.appliedMode);
          }}
        />
      </div>
    </div>
  );
}
