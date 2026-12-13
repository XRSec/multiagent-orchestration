/**
 * Purpose: Impact-precheck ProjectDeleteDialog preserving primary rootPath files on disk while offering worktree & archive cleanup.
 * Context: Calls GET /api/projects/:id/delete-preview on open and DELETE /api/projects/:id on confirm.
 * Exports/Usage: Export ProjectDeleteDialog and ProjectDeleteDialogProps from './ProjectDeleteDialog.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./projectStore.ts.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, GitBranch, ShieldCheck } from 'lucide-react';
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
  return (
    <div className="mbot-project-delete-safe" data-testid="project-delete-safe-banner">
      <ShieldCheck size={16} className="mbot-project-delete-safe__icon" aria-hidden="true" />
      <div className="mbot-project-delete-safe__body">
        <div className="mbot-project-delete-safe__title">磁盘源码文件将完好保留</div>
        <div className="mbot-project-delete-safe__desc">
          仅从 MBot 工作区移除项目登记，不会删除主目录 <code title={rootPath}>{rootPath}</code> 中的任何文件。
        </div>
      </div>
    </div>
  );
}

function DeleteImpactSummary({ preview }: { readonly preview: ProjectDeletePreview }) {
  const nonMainTrees = preview.worktrees.filter((w) => !w.isMain);
  return (
    <div className="mbot-project-delete-impact">
      {(preview.runningConversationCount > 0 || preview.dirtyWorktreeCount > 0) ? (
        <div className="mbot-project-delete-warnings">
          {preview.runningConversationCount > 0 ? (
            <Badge tone="warn" size="sm">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{preview.runningConversationCount} 个对话正在运行</span>
            </Badge>
          ) : null}
          {preview.dirtyWorktreeCount > 0 ? (
            <Badge tone="danger" size="sm">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{preview.dirtyWorktreeCount} 个 Worktree 有未提交改动</span>
            </Badge>
          ) : null}
        </div>
      ) : null}
      <div className="mbot-project-delete-stats">
        <span>关联对话：<strong>{preview.conversationCount}</strong></span>
        <span>关联 Routine：<strong>{preview.attachedRoutineCount}</strong></span>
        <span>托管 Worktree：<strong>{nonMainTrees.length}</strong></span>
      </div>
      {nonMainTrees.length > 0 ? (
        <ul className="mbot-project-delete-trees">
          {nonMainTrees.map((wt) => (
            <li key={wt.path} className="mbot-project-delete-trees__item">
              <GitBranch size={12} aria-hidden="true" />
              <span className="mbot-project-delete-trees__branch">{wt.branch || 'detached'}</span>
              <span className="mbot-project-delete-trees__path" title={wt.path}>{wt.path}</span>
              <Badge tone={wt.isDirty ? 'warn' : 'ok'} size="xs">
                {wt.isDirty ? '未提交改动' : '干净'}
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
  return (
    <div className="mbot-project-delete-options">
      {preview.cleanManagedWorktreeCount > 0 ? (
        <label className="mbot-project-checkbox-row">
          <input type="checkbox" checked={alsoRemoveCleanWorktrees} onChange={(e) => onToggleClean(e.target.checked)} />
          <span>同时清理干净的托管 Worktree ({preview.cleanManagedWorktreeCount})</span>
        </label>
      ) : null}
      {preview.dirtyWorktreeCount > 0 ? (
        <label className="mbot-project-checkbox-row mbot-project-checkbox-row--danger">
          <input type="checkbox" checked={forceRemoveDirtyWorktrees} onChange={(e) => onToggleDirty(e.target.checked)} />
          <span>同时强制移除含未提交改动的 Worktree ({preview.dirtyWorktreeCount})（不可恢复）</span>
        </label>
      ) : null}
      {preview.conversationCount > 0 ? (
        <label className="mbot-project-checkbox-row">
          <input type="checkbox" checked={archiveConversations} onChange={(e) => onToggleArchive(e.target.checked)} />
          <span>同时归档项目下的历史对话 ({preview.conversationCount})</span>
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
  const st = useProjectDeleteState(open, project, onDeleted, onClose);
  const title = project ? `移除项目「${project.name}」` : '移除项目';

  return (
    <Dialog
      open={open && Boolean(project)} onClose={onClose} title={title} maxWidth="md"
      footer={(
        <>
          <Button variant="ghost" size="sm" disabled={st.submitting} onClick={onClose}>取消</Button>
          <Button variant="danger" size="sm" disabled={st.loading || st.submitting || !project} data-testid="project-delete-confirm-btn" onClick={() => void st.handleConfirm()}>
            {st.submitting ? '移除中…' : '确认移除项目'}
          </Button>
        </>
      )}
    >
      {project ? (
        <div className="mbot-project-delete-body" data-testid="project-delete-dialog">
          <DeleteSafetyBanner rootPath={project.rootPath} />
          {st.loading ? <p className="mbot-project-field__hint">正在扫描项目运行状态与 Worktree…</p> : null}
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
