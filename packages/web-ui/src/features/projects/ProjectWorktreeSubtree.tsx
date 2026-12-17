/**
 * Purpose: Collapsible Worktree Subtree rows & CreateWorktreeDialog for 1-Project-to-N-Worktrees sidebar visualization.
 * Context: Renders main + feature worktrees under a project with branch pills, dirty dots, '+' pinned chat creation, and safe delete.
 * Exports/Usage: Export ProjectWorktreeSubtree, CreateWorktreeDialog, and bucketConversationsByTree.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ./worktreePathFolding.ts.
 */
import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, GitBranch, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ProjectSummary, ProjectTreeEntry } from '../../api/projectsClient.ts';
import { Button, Dialog, Input, showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { projectStore } from './projectStore.ts';
import { normalizeProjectPath } from './worktreePathFolding.ts';
import './projects.css';

export interface ProjectTreeBucket {
  readonly tree: ProjectTreeEntry;
  readonly conversations: readonly ConversationRecord[];
}

export function bucketConversationsByTree(
  project: ProjectSummary,
  conversations: readonly ConversationRecord[],
): ProjectTreeBucket[] {
  const buckets = new Map<string, { tree: ProjectTreeEntry; conversations: ConversationRecord[] }>();
  for (const tree of project.trees) {
    buckets.set(normalizeProjectPath(tree.path), { tree, conversations: [] });
  }
  const mainKey = project.trees.find((t) => t.isMain)
    ? normalizeProjectPath(project.trees.find((t) => t.isMain)!.path)
    : normalizeProjectPath(project.rootPath);
  if (!buckets.has(mainKey)) {
    buckets.set(mainKey, {
      tree: {
        path: project.rootPath, name: 'main', branch: 'main', head: '', isMain: true,
        isDirty: false, isOrphanPreparing: false, conversationCount: 0, activeTurnCount: 0,
      },
      conversations: [],
    });
  }
  for (const conv of conversations) {
    const execKey = normalizeProjectPath(conv.cwd);
    const target = buckets.get(execKey) ?? buckets.get(mainKey)!;
    target.conversations.push(conv);
  }
  return Array.from(buckets.values());
}

function WorktreeRow({
  project, bucket, expanded, onToggleExpand, onStartChatInTree, onRemoveTree,
}: {
  readonly project: ProjectSummary; readonly bucket: ProjectTreeBucket; readonly expanded: boolean;
  readonly onToggleExpand: () => void; readonly onStartChatInTree: (tree: ProjectTreeEntry, project: ProjectSummary) => void;
  readonly onRemoveTree: (tree: ProjectTreeEntry) => void;
}) {
  const { t } = useTranslation('routines');
  const { tree, conversations } = bucket;
  const branchLabel = tree.isMain ? (tree.branch || 'main') : (tree.branch || tree.name);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const canDelete = !tree.isMain && tree.activeTurnCount === 0;
  return (
    <div className="mbot-wt-row" data-testid="project-worktree-row" data-tree-main={tree.isMain ? '1' : '0'}>
      <button type="button" className="mbot-wt-row__toggle" aria-expanded={expanded} title={`${tree.path}${tree.isDirty ? t('projects.worktree.dirtyTooltipSuffix') : ''}`} onClick={onToggleExpand}>
        <Chevron size={11} className="mbot-wt-row__chevron" aria-hidden="true" />
        <GitBranch size={11} className="mbot-wt-row__icon" aria-hidden="true" />
        <span className="mbot-wt-row__branch">{branchLabel}</span>
        {tree.isDirty ? <span className="mbot-wt-row__dirty-dot" title={t('projects.worktree.dirtyLabel')} aria-label={t('projects.worktree.dirtyLabel')} /> : null}
        {tree.activeTurnCount > 0 ? <span className="mbot-project-header__dot" aria-label={t('projects.worktree.runningLabel')} /> : null}
        <span className="mbot-wt-row__count">{conversations.length}</span>
      </button>
      <div className="mbot-wt-row__actions">
        <button type="button" className="mbot-wt-row__btn" aria-label={t('projects.worktree.newChatInBranch', { branch: branchLabel })} title={t('projects.worktree.newChatInBranch', { branch: branchLabel })} data-testid="worktree-new-chat-btn" onClick={() => onStartChatInTree(tree, project)}>
          <Plus size={12} aria-hidden="true" />
        </button>
        {canDelete ? (
          <button type="button" className="mbot-wt-row__btn mbot-wt-row__btn--danger" aria-label={t('projects.worktree.cleanWorktree', { branch: branchLabel })} title={t('projects.worktree.cleanWorktree', { branch: branchLabel })} data-testid="worktree-remove-btn" onClick={() => onRemoveTree(tree)}>
            <Trash2 size={11} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface ProjectWorktreeSubtreeProps {
  readonly project: ProjectSummary;
  readonly conversations: readonly ConversationRecord[];
  readonly forceExpand?: boolean;
  readonly renderConversations: (convs: readonly ConversationRecord[]) => ReactNode;
  readonly onStartChatInTree: (tree: ProjectTreeEntry, project: ProjectSummary) => void;
}

export function ProjectWorktreeSubtree({
  project, conversations, forceExpand = false, renderConversations, onStartChatInTree,
}: ProjectWorktreeSubtreeProps) {
  const buckets = bucketConversationsByTree(project, conversations);
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});

  const handleRemoveTree = async (tree: ProjectTreeEntry): Promise<void> => {
    const branch = tree.branch || tree.name;
    if (tree.isDirty && typeof window !== 'undefined') {
      const confirmed = window.confirm(i18n.t('routines:projects.worktree.confirmDirtyRemove', { branch }));
      if (!confirmed) return;
    }
    try {
      await projectStore.removeWorktree(project.rootPath, tree.path, tree.isDirty);
      showToast({ kind: 'success', title: i18n.t('routines:projects.worktree.removedTitle'), detail: branch });
    } catch (err) {
      showToast({ kind: 'error', title: i18n.t('routines:projects.worktree.removeFailed'), detail: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div className="mbot-wt-subtree" data-testid="project-worktree-subtree">
      {buckets.map((bucket) => {
        const key = bucket.tree.path;
        const expanded = forceExpand || !collapsedMap[key];
        return (
          <div key={key} className="mbot-wt-branch-group">
            <WorktreeRow
              project={project} bucket={bucket} expanded={expanded}
              onToggleExpand={() => setCollapsedMap((prev) => ({ ...prev, [key]: !prev[key] }))}
              onStartChatInTree={onStartChatInTree}
              onRemoveTree={(t) => void handleRemoveTree(t)}
            />
            {expanded && bucket.conversations.length > 0 ? (
              <div className="mbot-wt-branch-group__list">{renderConversations(bucket.conversations)}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function useCreateWorktreeSubmit(project: ProjectSummary | null, onClose: () => void) {
  const [branchName, setBranchName] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      const created = await projectStore.createWorktree(project.id, {
        branchName: branchName.trim() || undefined,
        taskLabel: branchName.trim() || 'feature',
        baseRef: baseRef.trim() || undefined,
      });
      showToast({ kind: 'success', title: i18n.t('routines:projects.worktree.createdTitle'), detail: created.branch || created.name });
      setBranchName('');
      setBaseRef('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return { branchName, setBranchName, baseRef, setBaseRef, busy, error, submit };
}

export function CreateWorktreeDialog({
  open, project, onClose,
}: { readonly open: boolean; readonly project: ProjectSummary | null; readonly onClose: () => void }) {
  const { t } = useTranslation(['routines', 'common']);
  const st = useCreateWorktreeSubmit(project, onClose);
  const title = project
    ? t('projects.worktree.createDialogTitleWithProject', { name: project.name })
    : t('projects.worktree.createDialogTitle');
  return (
    <Dialog
      open={open && Boolean(project)} onClose={onClose}
      title={title} maxWidth="sm"
      footer={(
        <>
          <Button variant="ghost" size="sm" disabled={st.busy} onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="cta" size="sm" disabled={st.busy || !project} onClick={() => void st.submit()}>
            {st.busy ? t('projects.worktree.creating') : t('projects.worktree.createBtn')}
          </Button>
        </>
      )}
    >
      <div className="mbot-project-editor">
        <div className="mbot-project-field">
          <label className="mbot-project-field__label">{t('projects.worktree.branchLabel')}</label>
          <Input size="sm" value={st.branchName} placeholder={t('projects.worktree.branchPlaceholder')} aria-label={t('projects.worktree.branchAria')} onChange={(e) => st.setBranchName(e.target.value)} />
        </div>
        <div className="mbot-project-field">
          <label className="mbot-project-field__label">{t('projects.worktree.baseRefLabel')}</label>
          <Input size="sm" value={st.baseRef} placeholder={project?.defaultBaseBranch || t('projects.worktree.baseRefPlaceholder')} aria-label={t('projects.worktree.baseRefAria')} onChange={(e) => st.setBaseRef(e.target.value)} />
        </div>
        {st.error ? <div className="mbot-project-error" role="alert">{st.error}</div> : null}
      </div>
    </Dialog>
  );
}

export function buildDiscoveredProjectSummary(input: {
  readonly rootPath: string;
  readonly name: string;
  readonly updatedAt: string;
  readonly conversationCount: number;
}): ProjectSummary {
  const rootPath = input.rootPath || '.';
  return {
    id: `discovered:${rootPath}`, name: input.name, rootPath, extraDirs: [],
    icon: null, instructions: '', worktreeEnabled: false, defaultBaseBranch: null,
    pinned: false, createdAt: input.updatedAt, updatedAt: input.updatedAt,
    registered: false,
    trees: [{
      path: rootPath, name: 'main', branch: 'main', head: '', isMain: true,
      isDirty: false, isOrphanPreparing: false, conversationCount: input.conversationCount, activeTurnCount: 0,
    }],
    conversationCount: input.conversationCount, runningConversationCount: 0,
  };
}

export async function startChatPinnedToWorktree(
  tree: ProjectTreeEntry,
  project: ProjectSummary,
  partners: readonly RegisteredPartnerRecord[],
  onFallbackNewInProject: (cwd: string) => void,
): Promise<void> {
  const state = daemonStore.getState();
  const lead = partners.find((p) => p.partnerId === 'default' || p.mainAgent) ?? partners[0];
  if (state.connectionStatus !== 'connected' || !lead) {
    onFallbackNewInProject(tree.path);
    return;
  }
  try {
    const created = await daemonStore.createConversation({
      kind: 'dm', title: `${project.name} · ${tree.branch || tree.name}`, cwd: tree.path,
      keepAlive: true, members: [{ partnerId: lead.partnerId, harness: lead.defaultHarness, role: 'lead' }],
    });
    await daemonStore.updateConversationMeta(created.id, {
      projectDir: project.rootPath,
      ...(project.extraDirs.length > 0 ? { extraDirs: [...project.extraDirs] } : {}),
    });
    await daemonStore.selectConversation(created.id);
  } catch {
    onFallbackNewInProject(tree.path);
  }
}
