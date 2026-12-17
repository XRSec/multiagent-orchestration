/**
 * Purpose: Impact-precheck ProjectDeleteDialog preserving primary rootPath files on disk while offering worktree & archive cleanup.
 * Context: Calls GET /api/projects/:id/delete-preview on open and DELETE /api/projects/:id on confirm.
 * Exports/Usage: Export ProjectDeleteDialog and ProjectDeleteDialogProps from './ProjectDeleteDialog.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./projectStore.ts.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, GitBranch, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  getProjectDeletePreview,
  type ProjectDeletePreview,
  type ProjectSummary,
} from '../../api/projectsClient.ts';
import { Badge, Button, Dialog } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { projectStore } from './projectStore.ts';
import './projects.css';

export interface ProjectDeleteDialogProps {
  readonly open: boolean;
  readonly project: ProjectSummary | null;
  readonly onClose: () => void;
  readonly onDeleted?: (deletedId: string) => void;
}

function DeleteSafetyBanner({ rootPath }: { readonly rootPath: string }) {
  const { t } = useTranslation('routines');
  const [prefix, suffix = ''] = t('projects.delete.safeDesc', { path: '__CODE_SLOT__' }).split('__CODE_SLOT__');
  return (
    <div className="mbot-project-delete-safe" data-testid="project-delete-safe-banner">
      <ShieldCheck size={16} className="mbot-project-delete-safe__icon" aria-hidden="true" />
      <div className="mbot-project-delete-safe__body">
        <div className="mbot-project-delete-safe__title">{t('projects.delete.safeTitle')}</div>
        <div className="mbot-project-delete-safe__desc">
          {prefix}<code title={rootPath}>{rootPath}</code>{suffix}
        </div>
      </div>
    </div>
  );
}

function DeleteImpactSummary({ preview }: { readonly preview: ProjectDeletePreview }) {
  const { t } = useTranslation('routines');
  const nonMainTrees = preview.worktrees.filter((w) => !w.isMain);
  return (
    <div className="mbot-project-delete-impact">
      {(preview.runningConversationCount > 0 || preview.dirtyWorktreeCount > 0) ? (
        <div className="mbot-project-delete-warnings">
          {preview.runningConversationCount > 0 ? (
            <Badge tone="warn" size="sm">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{t('projects.delete.runningConvs', { count: preview.runningConversationCount })}</span>
            </Badge>
          ) : null}
          {preview.dirtyWorktreeCount > 0 ? (
            <Badge tone="danger" size="sm">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{t('projects.delete.dirtyWorktrees', { count: preview.dirtyWorktreeCount })}</span>
            </Badge>
          ) : null}
        </div>
      ) : null}
      <div className="mbot-project-delete-stats">
        <span>{t('projects.delete.statConversations')}<strong>{preview.conversationCount}</strong></span>
        <span>{t('projects.delete.statRoutines')}<strong>{preview.attachedRoutineCount}</strong></span>
        <span>{t('projects.delete.statManagedWorktrees')}<strong>{nonMainTrees.length}</strong></span>
      </div>
      {nonMainTrees.length > 0 ? (
        <ul className="mbot-project-delete-trees">
          {nonMainTrees.map((wt) => (
            <li key={wt.path} className="mbot-project-delete-trees__item">
              <GitBranch size={12} aria-hidden="true" />
              <span className="mbot-project-delete-trees__branch">{wt.branch || 'detached'}</span>
              <span className="mbot-project-delete-trees__path" title={wt.path}>{wt.path}</span>
              <Badge tone={wt.isDirty ? 'warn' : 'ok'} size="xs">
                {wt.isDirty ? t('projects.delete.dirtyBadge') : t('projects.delete.cleanBadge')}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function DeleteOptionsCheckboxes({
  preview,
  alsoRemoveCleanWorktrees,
  forceRemoveDirtyWorktrees,
  archiveConversations,
  onToggleClean,
  onToggleDirty,
  onToggleArchive,
}: {
  readonly preview: ProjectDeletePreview;
  readonly alsoRemoveCleanWorktrees: boolean;
  readonly forceRemoveDirtyWorktrees: boolean;
  readonly archiveConversations: boolean;
  readonly onToggleClean: (checked: boolean) => void;
  readonly onToggleDirty: (checked: boolean) => void;
  readonly onToggleArchive: (checked: boolean) => void;
}) {
  const { t } = useTranslation('routines');
  return (
    <div className="mbot-project-delete-options">
      {preview.cleanManagedWorktreeCount > 0 ? (
        <label className="mbot-project-checkbox-row">
          <input type="checkbox" checked={alsoRemoveCleanWorktrees} onChange={(e) => onToggleClean(e.target.checked)} />
          <span>{t('projects.delete.removeCleanWorktrees', { count: preview.cleanManagedWorktreeCount })}</span>
        </label>
      ) : null}
      {preview.dirtyWorktreeCount > 0 ? (
        <label className="mbot-project-checkbox-row mbot-project-checkbox-row--danger">
          <input type="checkbox" checked={forceRemoveDirtyWorktrees} onChange={(e) => onToggleDirty(e.target.checked)} />
          <span>{t('projects.delete.forceRemoveDirtyWorktrees', { count: preview.dirtyWorktreeCount })}</span>
        </label>
      ) : null}
      {preview.conversationCount > 0 ? (
        <label className="mbot-project-checkbox-row">
          <input type="checkbox" checked={archiveConversations} onChange={(e) => onToggleArchive(e.target.checked)} />
          <span>{t('projects.delete.archiveConversations', { count: preview.conversationCount })}</span>
        </label>
      ) : null}
    </div>
  );
}

function useProjectDeleteState(open: boolean, project: ProjectSummary | null, onDeleted?: (id: string) => void, onClose?: () => void) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [preview, setPreview] = useState<ProjectDeletePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removeClean, setRemoveClean] = useState(false);
  const [forceDirty, setForceDirty] = useState(false);
  const [archiveConvs, setArchiveConvs] = useState(false);

  useEffect(() => {
    if (!open || !project) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPreview(null);
    setRemoveClean(false);
    setForceDirty(false);
    setArchiveConvs(false);
    void getProjectDeletePreview(project.id, { baseUrl: daemonBaseUrl })
      .then((res) => { if (!cancelled) setPreview(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, project, daemonBaseUrl]);

  const handleConfirm = async (): Promise<void> => {
    if (!project) return;
    setSubmitting(true);
    setError(null);
    try {
      await projectStore.deleteProject(project.id, {
        alsoRemoveCleanWorktrees: removeClean,
        forceRemoveDirtyWorktrees: forceDirty,
        archiveConversations: archiveConvs,
      });
      if (archiveConvs) void daemonStore.refreshConversations?.();
      onDeleted?.(project.id);
      onClose?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return { preview, loading, submitting, error, removeClean, setRemoveClean, forceDirty, setForceDirty, archiveConvs, setArchiveConvs, handleConfirm };
}

export function ProjectDeleteDialog({ open, project, onClose, onDeleted }: ProjectDeleteDialogProps) {
  const { t } = useTranslation(['routines', 'common']);
  const st = useProjectDeleteState(open, project, onDeleted, onClose);
  const title = project ? t('projects.delete.titleWithName', { name: project.name }) : t('projects.delete.title');

  return (
    <Dialog
      open={open && Boolean(project)} onClose={onClose} title={title} maxWidth="md"
      footer={(
        <>
          <Button variant="ghost" size="sm" disabled={st.submitting} onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="danger" size="sm" disabled={st.loading || st.submitting || !project} data-testid="project-delete-confirm-btn" onClick={() => void st.handleConfirm()}>
            {st.submitting ? t('projects.delete.removing') : t('projects.delete.confirmRemove')}
          </Button>
        </>
      )}
    >
      {project ? (
        <div className="mbot-project-delete-body" data-testid="project-delete-dialog">
          <DeleteSafetyBanner rootPath={project.rootPath} />
          {st.loading ? <p className="mbot-project-field__hint">{t('projects.delete.scanning')}</p> : null}
          {st.preview ? (
            <>
              <DeleteImpactSummary preview={st.preview} />
              <DeleteOptionsCheckboxes
                preview={st.preview} alsoRemoveCleanWorktrees={st.removeClean}
                forceRemoveDirtyWorktrees={st.forceDirty} archiveConversations={st.archiveConvs}
                onToggleClean={st.setRemoveClean} onToggleDirty={st.setForceDirty} onToggleArchive={st.setArchiveConvs}
              />
            </>
          ) : null}
          {st.error ? <div className="mbot-project-error" role="alert">{st.error}</div> : null}
        </div>
      ) : null}
    </Dialog>
  );
}
