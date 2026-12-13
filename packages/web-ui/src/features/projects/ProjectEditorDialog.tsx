/**
 * Purpose: First-class ProjectEditorDialog (Create & Edit) with Local/Git-Clone dual-source, URL auto-switch, 4-in-1 icon, extraDirs, and worktree toggle.
 * Context: Opened from Sidebar 新建项目/项目设置 and Hero '+ 新建项目…'; aligns 100% with T149 POST/PATCH /api/projects contracts.
 * Exports/Usage: Export ProjectEditorDialog, ProjectEditorDialogProps, detectGitRepositoryUrlInput, and mergeProjectExtraDir.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../chat/DirectoryPickerModal.tsx, ./ProjectAvatar.tsx, ./projectStore.ts.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { FolderOpen, GitBranch, Plus, X } from 'lucide-react';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import { Button, Dialog, Input, SegmentedControl, Switch, Textarea } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { DirectoryPickerModal } from '../chat/DirectoryPickerModal.tsx';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { ProjectAvatar, ProjectIconPickerPanel } from './ProjectAvatar.tsx';
import {
  ProjectAutoIconBanner,
  useProjectAutoIconPreview,
  type ProjectAutoIconPreviewState,
} from './ProjectAutoIconBanner.tsx';
import { ProjectFeatureIntroSheet, useProjectFeatureIntroState } from './ProjectFeatureIntroSheet.tsx';
import { projectStore, useProjectStore } from './projectStore.ts';
import { extractPathBasename, normalizeProjectPath } from './worktreePathFolding.ts';
import './projects.css';

export type ProjectSourceMode = 'local' | 'clone';
export const MAX_PROJECT_EXTRA_DIRS = 10;

export interface ProjectEditorDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly project?: ProjectSummary | null;
  readonly initialRootPath?: string;
  readonly onClose: () => void;
  readonly onSaved?: (project: ProjectSummary) => void;
}

export interface GitUrlDetectionResult {
  readonly isGitUrl: boolean;
  readonly repositoryUrl: string;
  readonly derivedName: string;
}

interface ProjectEditorDraft {
  readonly source: ProjectSourceMode;
  readonly name: string;
  readonly rootPath: string;
  readonly repositoryUrl: string;
  readonly icon: string | null;
  readonly extraDirs: readonly string[];
  readonly instructions: string;
  readonly worktreeEnabled: boolean;
  readonly defaultBaseBranch: string;
}

const SCP_GIT_URL_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;
const SOURCE_OPTIONS: ReadonlyArray<{ value: ProjectSourceMode; label: string }> = [
  { value: 'local', label: '本地文件夹' },
  { value: 'clone', label: '仓库导入' },
];

export function detectGitRepositoryUrlInput(rawValue: string): GitUrlDetectionResult {
  const trimmed = rawValue.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('..') || /ext::|fd::/i.test(trimmed)) {
    return { isGitUrl: false, repositoryUrl: '', derivedName: '' };
  }
  const lower = trimmed.toLowerCase();
  const isHttpsOrSsh = lower.startsWith('https://') || lower.startsWith('ssh://');
  const isScp = SCP_GIT_URL_RE.test(trimmed);
  if (!isHttpsOrSsh && !isScp) {
    return { isGitUrl: false, repositoryUrl: '', derivedName: '' };
  }
  const cleanPath = trimmed.replace(/\/+$/, '');
  const lastColon = isScp ? cleanPath.lastIndexOf(':') : -1;
  const pathPart = lastColon >= 0 ? cleanPath.slice(lastColon + 1) : cleanPath;
  const segments = pathPart.split('/').filter(Boolean);
  const slug = (segments[segments.length - 1] ?? '').replace(/\.git$/i, '').trim();
  return { isGitUrl: Boolean(slug), repositoryUrl: trimmed, derivedName: slug || 'project' };
}

export function sanitizeProjectFolderPreview(rawName: string): string {
  const clean = rawName.trim().replace(/\.git$/i, '').replace(/[<>:"/\\|?*]+/g, '-').replace(/\s+/g, '-');
  return clean.replace(/^-+|-+$/g, '') || 'new-project';
}

export function mergeProjectExtraDir(existing: readonly string[], candidate: string, primaryRoot: string): string[] | null {
  const clean = normalizeProjectPath(candidate);
  const root = normalizeProjectPath(primaryRoot);
  if (!clean || clean === root || existing.length >= MAX_PROJECT_EXTRA_DIRS) return null;
  const normalizedList = existing.map(normalizeProjectPath).filter((d) => d && d !== root);
  if (normalizedList.includes(clean)) return null;
  return [...normalizedList, clean];
}

function buildInitialDraft(mode: 'create' | 'edit', project?: ProjectSummary | null, initialRootPath?: string): ProjectEditorDraft {
  if (mode === 'edit' && project) {
    return {
      source: 'local',
      name: project.name,
      rootPath: project.rootPath,
      repositoryUrl: '',
      icon: project.icon,
      extraDirs: [...project.extraDirs],
      instructions: project.instructions,
      worktreeEnabled: project.worktreeEnabled,
      defaultBaseBranch: project.defaultBaseBranch ?? '',
    };
  }
  const root = initialRootPath?.trim() ?? '';
  return {
    source: 'local',
    name: root ? extractPathBasename(root) : '',
    rootPath: root,
    repositoryUrl: '',
    icon: null,
    extraDirs: [],
    instructions: '',
    worktreeEnabled: false,
    defaultBaseBranch: '',
  };
}

function SourceTargetSection({
  mode, source, rootPath, repositoryUrl, name, defaultCreationRoot,
  onSourceChange, onRootPathChange, onRepoUrlChange, onPickFolder,
}: {
  readonly mode: 'create' | 'edit'; readonly source: ProjectSourceMode; readonly rootPath: string;
  readonly repositoryUrl: string; readonly name: string; readonly defaultCreationRoot: string;
  readonly onSourceChange: (next: ProjectSourceMode) => void; readonly onRootPathChange: (next: string) => void;
  readonly onRepoUrlChange: (next: string) => void; readonly onPickFolder: () => void;
}) {
  if (mode === 'edit') {
    return (
      <div className="mbot-project-field">
        <label className="mbot-project-field__label">项目根目录</label>
        <div className="mbot-project-readonly-path" title={rootPath}>{rootPath}</div>
      </div>
    );
  }
  const previewDest = `${defaultCreationRoot || '~/Projects'}/${sanitizeProjectFolderPreview(name)}`;
  return (
    <div className="mbot-project-field">
      <SegmentedControl options={SOURCE_OPTIONS} value={source} onChange={onSourceChange} size="sm" fullWidth ariaLabel="项目来源" />
      {source === 'local' ? (
        <>
          <div className="mbot-project-path-row">
            <Input size="sm" value={rootPath} placeholder="选择已有文件夹，或留空自动新建…" aria-label="本地项目目录" data-testid="project-editor-root-input" onChange={(e) => onRootPathChange(e.target.value)} />
            <Button variant="secondary" size="sm" onClick={onPickFolder} data-testid="project-editor-browse-btn">
              <FolderOpen size={13} aria-hidden="true" />
              <span>浏览…</span>
            </Button>
          </div>
          {!rootPath.trim() ? <p className="mbot-project-field__hint">留空将在 <code>{previewDest}</code> 自动创建新文件夹</p> : null}
        </>
      ) : (
        <>
          <Input size="sm" value={repositoryUrl} placeholder="https://github.com/org/repo.git 或 git@host:org/repo.git" aria-label="Git 仓库地址" data-testid="project-editor-repo-url-input" onChange={(e) => onRepoUrlChange(e.target.value)} />
          <p className="mbot-project-field__hint">将克隆至 <code>{previewDest}</code></p>
        </>
      )}
    </div>
  );
}

function ExtraDirsField({
  extraDirs, primaryRoot, onAddDir, onRemoveDir, onPickExtraDir,
}: {
  readonly extraDirs: readonly string[];
  readonly primaryRoot: string;
  readonly onAddDir: (dir: string) => boolean;
  readonly onRemoveDir: (dir: string) => void;
  readonly onPickExtraDir: () => void;
}) {
  const [draft, setDraft] = useState('');
  const atLimit = extraDirs.length >= MAX_PROJECT_EXTRA_DIRS;
  const applyDraft = () => { if (draft.trim() && onAddDir(draft)) setDraft(''); };
  return (
    <div className="mbot-project-field">
      <div className="mbot-project-field__head">
        <label className="mbot-project-field__label">共享关联目录 (extraDirs)</label>
        <span className="mbot-project-field__meta">{extraDirs.length}/{MAX_PROJECT_EXTRA_DIRS}</span>
      </div>
      {extraDirs.length > 0 ? (
        <div className="mbot-project-extra-list">
          {extraDirs.map((dir) => (
            <div key={dir} className="mbot-project-extra-chip">
              <span className="mbot-project-extra-chip__text" title={dir}>{dir}</span>
              <button type="button" className="mbot-project-extra-chip__remove" aria-label={`移除关联目录 ${dir}`} onClick={() => onRemoveDir(dir)}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="mbot-project-path-row">
        <Input
          size="sm" value={draft} disabled={atLimit} placeholder="添加额外授权读取/搜索的目录…" aria-label="新增关联目录"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyDraft(); } }}
        />
        <Button variant="secondary" size="sm" disabled={atLimit} onClick={onPickExtraDir}>浏览</Button>
        <Button variant="secondary" size="sm" disabled={atLimit || !draft.trim() || !mergeProjectExtraDir(extraDirs, draft, primaryRoot)} onClick={applyDraft}>
          <Plus size={13} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

async function saveProjectDraft(
  mode: 'create' | 'edit',
  draft: ProjectEditorDraft,
  project?: ProjectSummary | null,
): Promise<ProjectSummary> {
  if (mode === 'edit' && project && project.registered) {
    return projectStore.updateProject(project.id, {
      name: draft.name.trim() || project.name,
      extraDirs: draft.extraDirs,
      icon: draft.icon,
      instructions: draft.instructions,
      worktreeEnabled: draft.worktreeEnabled,
      defaultBaseBranch: draft.defaultBaseBranch.trim() || null,
    });
  }
  return projectStore.createProject({
    source: draft.source,
    name: draft.name.trim() || undefined,
    rootPath: draft.source === 'local' ? (draft.rootPath.trim() || undefined) : undefined,
    repositoryUrl: draft.source === 'clone' ? draft.repositoryUrl.trim() : undefined,
    extraDirs: draft.extraDirs,
    icon: draft.icon,
    instructions: draft.instructions,
    worktreeEnabled: draft.worktreeEnabled,
    defaultBaseBranch: draft.defaultBaseBranch.trim() || null,
  });
}

interface ProjectIdentitySectionProps {
  readonly mode: 'create' | 'edit'; readonly draft: ProjectEditorDraft;
  readonly autoIcon: ProjectAutoIconPreviewState; readonly showAutoIconBanner: boolean;
  readonly setDraft: Dispatch<SetStateAction<ProjectEditorDraft>>;
  readonly pickerOpen: boolean; readonly setPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly daemonBaseUrl: string; readonly onNameChange: (value: string) => void;
}

function ProjectIdentitySection({
  mode, draft, autoIcon, showAutoIconBanner, setDraft, pickerOpen, setPickerOpen, daemonBaseUrl, onNameChange,
}: ProjectIdentitySectionProps) {
  const previewIcon = draft.icon ?? autoIcon.meta?.icon ?? null;
  return (
    <>
      <div className="mbot-project-identity-row">
        <ProjectAvatar
          icon={previewIcon} name={draft.name || extractPathBasename(draft.rootPath) || '项目'}
          seed={draft.rootPath || draft.name} size="lg" onClick={() => setPickerOpen((v) => !v)}
        />
        <div className="mbot-project-identity-row__fields">
          <label className="mbot-project-field__label">项目名称</label>
          <Input
            size="sm" value={draft.name}
            placeholder={mode === 'create' ? '输入名称，或直接粘贴 Git 仓库 URL…' : '项目显示名称'}
            aria-label="项目名称" data-testid="project-editor-name-input"
            onChange={(e) => onNameChange(e.target.value)}
          />
        </div>
      </div>
      {pickerOpen ? (
        <ProjectIconPickerPanel
          icon={previewIcon} projectName={draft.name || '项目'} seed={draft.rootPath || draft.name}
          baseUrl={daemonBaseUrl} onChangeIcon={(next) => setDraft((d) => ({ ...d, icon: next }))}
        />
      ) : null}
      {showAutoIconBanner ? (
        <ProjectAutoIconBanner
          manualIcon={draft.icon} meta={autoIcon.meta} loading={autoIcon.loading}
          refreshing={autoIcon.refreshing} canRefresh={autoIcon.canRefresh}
          onRestoreDefault={() => setDraft((d) => ({ ...d, icon: null }))}
          onAdoptCandidate={(candidateIcon) => setDraft((d) => ({ ...d, icon: candidateIcon }))}
          onRefresh={autoIcon.refresh}
        />
      ) : null}
    </>
  );
}

function ProjectPolicyFields({
  draft, setDraft,
}: {
  readonly draft: ProjectEditorDraft;
  readonly setDraft: Dispatch<SetStateAction<ProjectEditorDraft>>;
}) {
  return (
    <>
      <div className="mbot-project-field">
        <label className="mbot-project-field__label">项目指令（可选）</label>
        <Textarea
          value={draft.instructions} rows={2} placeholder="为该项目的对话补充默认规范、构建命令或上下文约束…"
          aria-label="项目指令" onChange={(e) => setDraft((d) => ({ ...d, instructions: e.target.value }))}
        />
      </div>
      <div className="mbot-project-worktree-policy">
        <Switch
          checked={draft.worktreeEnabled}
          onCheckedChange={(checked) => setDraft((d) => ({ ...d, worktreeEnabled: checked }))}
          label="默认在新对话启用 Git Worktree 隔离" data-testid="project-editor-worktree-switch"
        />
        {draft.worktreeEnabled ? (
          <div className="mbot-project-branch-row">
            <GitBranch size={13} aria-hidden="true" />
            <Input
              size="sm" value={draft.defaultBaseBranch} placeholder="默认基准分支（留空使用当前 HEAD）"
              aria-label="默认基准分支" onChange={(e) => setDraft((d) => ({ ...d, defaultBaseBranch: e.target.value }))}
            />
          </div>
        ) : null}
      </div>
    </>
  );
}

interface ProjectEditorFormBodyProps extends ProjectIdentitySectionProps {
  readonly defaultCreationRoot: string; readonly error: string | null;
  readonly onPickFolder: () => void; readonly onPickExtraDir: () => void;
  readonly onRepoUrlChange: (value: string) => void; readonly onSetError: (msg: string | null) => void;
}

function ProjectEditorFormBody(props: ProjectEditorFormBodyProps) {
  const { mode, draft, setDraft, defaultCreationRoot, error, onPickFolder, onPickExtraDir, onRepoUrlChange, onSetError } = props;
  return (
    <div className="mbot-project-editor" data-testid="project-editor-dialog">
      <ProjectIdentitySection {...props} />
      <SourceTargetSection
        mode={mode} source={draft.source} rootPath={draft.rootPath} repositoryUrl={draft.repositoryUrl}
        name={draft.name} defaultCreationRoot={defaultCreationRoot}
        onSourceChange={(source) => setDraft((d) => ({ ...d, source }))}
        onRootPathChange={(next) => setDraft((d) => ({ ...d, rootPath: next, name: d.name.trim() ? d.name : extractPathBasename(next) }))}
        onRepoUrlChange={onRepoUrlChange} onPickFolder={onPickFolder}
      />
      <ExtraDirsField
        extraDirs={draft.extraDirs} primaryRoot={draft.rootPath}
        onAddDir={(dir) => {
          const merged = mergeProjectExtraDir(draft.extraDirs, dir, draft.rootPath);
          if (!merged) { onSetError('该目录已存在、与主目录重叠，或已达到 10 个上限。'); return false; }
          onSetError(null);
          setDraft((d) => ({ ...d, extraDirs: merged }));
          return true;
        }}
        onRemoveDir={(dir) => setDraft((d) => ({ ...d, extraDirs: d.extraDirs.filter((x) => x !== dir) }))}
        onPickExtraDir={onPickExtraDir}
      />
      <ProjectPolicyFields draft={draft} setDraft={setDraft} />
      {error ? <div className="mbot-project-error" role="alert">{error}</div> : null}
    </div>
  );
}

function useProjectEditorHandlers(
  props: ProjectEditorDialogProps, draft: ProjectEditorDraft, setDraft: Dispatch<SetStateAction<ProjectEditorDraft>>,
  dirPickerTarget: 'root' | 'extra' | null, setDirPickerTarget: Dispatch<SetStateAction<'root' | 'extra' | null>>,
  setSaving: Dispatch<SetStateAction<boolean>>, setError: Dispatch<SetStateAction<string | null>>,
) {
  const handleNameChange = (value: string) => {
    if (props.mode === 'create') {
      const detected = detectGitRepositoryUrlInput(value);
      if (detected.isGitUrl) {
        setDraft((d) => ({ ...d, source: 'clone', repositoryUrl: detected.repositoryUrl, name: detected.derivedName }));
        return;
      }
    }
    setDraft((d) => ({ ...d, name: value }));
  };
  const handleRepoUrlChange = (value: string) => {
    const detected = detectGitRepositoryUrlInput(value);
    setDraft((d) => ({ ...d, repositoryUrl: value, ...(detected.isGitUrl && !d.name.trim() ? { name: detected.derivedName } : {}) }));
  };
  const handleRootPicked = (selectedPath: string) => {
    if (dirPickerTarget === 'extra') {
      const merged = mergeProjectExtraDir(draft.extraDirs, selectedPath, draft.rootPath);
      if (merged) setDraft((d) => ({ ...d, extraDirs: merged }));
      else setError('该目录已存在、与主目录重叠，或已达到 10 个上限。');
    } else {
      setDraft((d) => ({ ...d, rootPath: selectedPath, name: d.name.trim() ? d.name : extractPathBasename(selectedPath) }));
    }
    setDirPickerTarget(null);
  };
  const handleSubmit = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await saveProjectDraft(props.mode, draft, props.project);
      props.onSaved?.(saved);
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return { handleNameChange, handleRepoUrlChange, handleRootPicked, handleSubmit };
}

function useProjectEditorState(props: ProjectEditorDialogProps, daemonBaseUrl: string) {
  const [draft, setDraft] = useState(() => buildInitialDraft(props.mode, props.project, props.initialRootPath));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dirPickerTarget, setDirPickerTarget] = useState<'root' | 'extra' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setDraft(buildInitialDraft(props.mode, props.project, props.initialRootPath));
    setPickerOpen(false);
    setDirPickerTarget(null);
    setError(null);
  }, [props.open, props.mode, props.project, props.initialRootPath]);

  const activeRootPath = props.mode === 'edit' || draft.source === 'local' ? draft.rootPath.trim() : '';
  const autoIcon = useProjectAutoIconPreview({
    open: props.open, mode: props.mode, rootPath: activeRootPath, project: props.project, baseUrl: daemonBaseUrl,
  });
  const handlers = useProjectEditorHandlers(props, draft, setDraft, dirPickerTarget, setDirPickerTarget, setSaving, setError);
  return {
    draft, setDraft, pickerOpen, setPickerOpen, dirPickerTarget, setDirPickerTarget,
    saving, error, setError, autoIcon, showAutoIconBanner: Boolean(activeRootPath), ...handlers,
  };
}

export function ProjectEditorDialog(props: ProjectEditorDialogProps) {
  const projectState = useProjectStore();
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const { isMobile: navMobile } = useMobileNav();
  const isMobile = navMobile || (typeof window !== 'undefined' && window.innerWidth <= 640);
  const intro = useProjectFeatureIntroState({
    open: props.open, mode: props.mode, isMobile, loaded: projectState.loaded,
    error: projectState.error, projectCount: projectState.projects.length, onClose: props.onClose,
  });
  const st = useProjectEditorState(props, daemonBaseUrl);
  if (intro.showingIntro) {
    return (
      <Dialog open={props.open} onClose={intro.dismissIntro} title="认识「项目」工作区" maxWidth="md">
        <ProjectFeatureIntroSheet onContinue={intro.advanceToForm} onDismiss={intro.dismissIntro} />
      </Dialog>
    );
  }
  const canSubmit = props.mode === 'edit'
    ? Boolean(st.draft.name.trim())
    : st.draft.source === 'clone' ? Boolean(st.draft.repositoryUrl.trim()) : Boolean(st.draft.name.trim() || st.draft.rootPath.trim());
  const submitLabel = st.saving ? (st.draft.source === 'clone' ? '正在克隆…' : '保存中…') : (props.mode === 'edit' ? '保存设置' : '创建项目');
  const footer = (
    <>
      <Button variant="ghost" size="sm" disabled={st.saving} onClick={props.onClose}>取消</Button>
      <Button variant="cta" size="sm" disabled={!canSubmit || st.saving} onClick={() => void st.handleSubmit()} data-testid="project-editor-submit-btn">
        {submitLabel}
      </Button>
    </>
  );

  return (
    <>
      <Dialog open={props.open} onClose={props.onClose} title={props.mode === 'edit' ? '项目设置' : '新建项目'} maxWidth="md" footer={footer}>
        <ProjectEditorFormBody
          mode={props.mode} draft={st.draft} autoIcon={st.autoIcon} showAutoIconBanner={st.showAutoIconBanner}
          setDraft={st.setDraft} pickerOpen={st.pickerOpen} setPickerOpen={st.setPickerOpen}
          defaultCreationRoot={projectState.defaultCreationRoot} daemonBaseUrl={daemonBaseUrl} error={st.error}
          onPickFolder={() => st.setDirPickerTarget('root')} onPickExtraDir={() => st.setDirPickerTarget('extra')}
          onNameChange={st.handleNameChange} onRepoUrlChange={st.handleRepoUrlChange} onSetError={st.setError}
        />
      </Dialog>
      <DirectoryPickerModal
        open={st.dirPickerTarget !== null}
        title={st.dirPickerTarget === 'extra' ? '选择关联目录' : '选择项目本地文件夹'}
        initialPath={st.dirPickerTarget === 'root' ? (st.draft.rootPath || projectState.defaultCreationRoot || undefined) : (st.draft.rootPath || undefined)}
        onClose={() => st.setDirPickerTarget(null)} onSelect={st.handleRootPicked}
      />
    </>
  );
}
