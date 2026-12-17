/**
 * Purpose: Sidebar project header row with desktop double-click inline rename and autoIcon avatar fallback.
 * Context: Extracted from ProjectGroupSection.tsx to keep it <= 485 lines while supporting T153 inline project rename.
 * Exports/Usage: Export ProjectGroupHeaderRow, ProjectHeaderInlineRename, and resolveProjectInlineRenameCommit.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ../projects/index.ts.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Clock, Folder, FolderOpen, Users } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import { showToast } from '../../components/ui/index.ts';
import { ProjectAvatar, projectStore } from '../projects/index.ts';
import '../projects/projects.css';
import { useMobileNav } from './mobileNavContext.ts';
import type { SidebarConversationGroup } from './sidebarViewOptions.ts';

export interface ProjectInlineRenameResolution {
  readonly shouldCommit: boolean;
  readonly nextName: string;
}

export function resolveProjectInlineRenameCommit(
  rawValue: string,
  currentName: string,
): ProjectInlineRenameResolution {
  const nextName = rawValue.trim();
  if (!nextName || nextName === currentName.trim()) {
    return { shouldCommit: false, nextName: currentName.trim() };
  }
  return { shouldCommit: true, nextName };
}

export interface ProjectHeaderInlineRenameProps {
  readonly project?: ProjectSummary;
  readonly label: string;
  readonly isProjectGroup: boolean;
  readonly editing: boolean;
  readonly onStartEdit: () => void;
  readonly onStopEdit: () => void;
  readonly isMobileOverride?: boolean;
}

function ProjectHeaderInlineRenameInput({
  project, fallbackLabel, onStopEdit,
}: {
  readonly project: ProjectSummary; readonly fallbackLabel: string; readonly onStopEdit: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const [draft, setDraft] = useState(project.name || fallbackLabel);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const doneRef = useRef(false);

  useEffect(() => { doneRef.current = false; inputRef.current?.focus(); inputRef.current?.select(); }, []);

  const commit = async (): Promise<void> => {
    if (doneRef.current) return;
    doneRef.current = true;
    const resolved = resolveProjectInlineRenameCommit(draft, project.name || fallbackLabel);
    if (!resolved.shouldCommit) { onStopEdit(); return; }
    setSaving(true);
    try {
      await projectStore.updateProject(project.id, { name: resolved.nextName });
    } catch (err) {
      showToast({ kind: 'error', title: i18n.t('sidebar:projects.renameProjectFailed'), detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
      onStopEdit();
    }
  };

  const handleKeyDown = (ev: KeyboardEvent<HTMLInputElement>): void => {
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); void commit(); return; }
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); doneRef.current = true; onStopEdit(); }
  };

  return (
    <input
      ref={inputRef} type="text" className="mbot-project-header__rename-input"
      data-testid="project-inline-rename-input" aria-label={t('projects.renameProjectAria')}
      value={draft} disabled={saving}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={handleKeyDown}
      onBlur={() => void commit()}
    />
  );
}

export function ProjectHeaderInlineRename({
  project, label, isProjectGroup, editing, onStartEdit, onStopEdit, isMobileOverride,
}: ProjectHeaderInlineRenameProps) {
  const { t } = useTranslation('sidebar');
  const { isMobile: navMobile } = useMobileNav();
  const isMobile = isMobileOverride ?? navMobile;
  const canRename = !isMobile && isProjectGroup && Boolean(project?.registered);

  if (editing && canRename && project) {
    return <ProjectHeaderInlineRenameInput project={project} fallbackLabel={label} onStopEdit={onStopEdit} />;
  }
  return (
    <span
      className="mbot-project-header__label"
      data-testid={canRename ? 'project-header-label' : undefined}
      title={canRename ? t('projects.doubleClickRenameTitle') : undefined}
      onDoubleClick={canRename ? (ev) => { ev.preventDefault(); ev.stopPropagation(); onStartEdit(); } : undefined}
    >
      {label}
    </span>
  );
}

function GroupHeaderLeadingIcon({ group, isOpen }: { group: SidebarConversationGroup; isOpen: boolean }) {
  if (group.kind === 'status') {
    return <span className={`mbot-status-group-dot mbot-status-group-dot--${group.statusBucket ?? 'idle'}`} aria-hidden="true" />;
  }
  if (group.kind === 'partner') return <Users size={13} className="mbot-project-header__folder" aria-hidden="true" />;
  if (group.kind === 'time') return <Clock size={13} className="mbot-project-header__folder" aria-hidden="true" />;
  const resolvedIcon = group.project ? (group.project.icon ?? group.project.autoIcon ?? null) : null;
  if (group.project && (group.project.registered || resolvedIcon)) {
    return <ProjectAvatar icon={resolvedIcon} name={group.groupLabel} seed={group.cwd || group.groupKey} size="xs" />;
  }
  const FolderIcon = isOpen ? FolderOpen : Folder;
  return <FolderIcon size={13} className="mbot-project-header__folder" aria-hidden="true" />;
}

export function ProjectGroupHeaderRow({
  group, isOpen, isThinking, onToggleCollapse, actions,
}: {
  readonly group: SidebarConversationGroup;
  readonly isOpen: boolean;
  readonly isThinking: boolean;
  readonly onToggleCollapse: () => void;
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('sidebar');
  const [editing, setEditing] = useState(false);
  const ChevronIcon = isOpen ? ChevronDown : ChevronRight;
  const headerTitle = group.kind === 'project' ? (group.cwd || t('projectGroups.defaultWorkspace')) : group.groupLabel;
  const labelNode = (
    <>
      <ChevronIcon size={12} className="mbot-project-header__chevron" aria-hidden="true" />
      <GroupHeaderLeadingIcon group={group} isOpen={isOpen} />
      <ProjectHeaderInlineRename
        project={group.project} label={group.groupLabel} isProjectGroup={group.kind === 'project'}
        editing={editing} onStartEdit={() => setEditing(true)} onStopEdit={() => setEditing(false)}
      />
      {isThinking && group.kind !== 'status' ? <span className="mbot-project-header__dot" aria-label={t('projects.thinkingAria')} /> : null}
      <span className="mbot-project-header__count">{group.conversations.length}</span>
    </>
  );

  return (
    <div className="mbot-project-header">
      {editing ? (
        <div className="mbot-project-header__toggle mbot-project-header__toggle--editing">{labelNode}</div>
      ) : (
        <button type="button" className="mbot-project-header__toggle" aria-expanded={isOpen} title={headerTitle} onClick={onToggleCollapse}>
          {labelNode}
        </button>
      )}
      {actions}
    </div>
  );
}
