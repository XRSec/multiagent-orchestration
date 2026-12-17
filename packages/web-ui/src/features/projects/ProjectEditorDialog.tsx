/**
 * Purpose: First-class ProjectEditorDialog (Create & Edit) with Local/Git-Clone dual-source, URL auto-switch, 4-in-1 icon, extraDirs, and worktree toggle.
 * Context: Opened from Sidebar new/settings and Hero '+ New Project...'; aligns 100% with T149 POST/PATCH /api/projects contracts.
 * Exports/Usage: Export ProjectEditorDialog, ProjectEditorDialogProps, detectGitRepositoryUrlInput, and mergeProjectExtraDir.
 * Prerequisites: React 19, react-i18next, ../../components/ui/index.ts, ../chat/DirectoryPickerModal.tsx, ./ProjectAvatar.tsx, ./ProjectEditorFormSections.tsx, ./projectStore.ts.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import { Button, Dialog, Input } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { DirectoryPickerModal } from '../chat/DirectoryPickerModal.tsx';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { ProjectAvatar, ProjectIconPickerPanel } from './ProjectAvatar.tsx';
import {
  ProjectAutoIconBanner,
  useProjectAutoIconPreview,
  type ProjectAutoIconPreviewState,
} from './ProjectAutoIconBanner.tsx';
import {
  ExtraDirsField,
  MAX_PROJECT_EXTRA_DIRS,
  ProjectPolicyFields,
  SourceTargetSection,
  mergeProjectExtraDir,
  sanitizeProjectFolderPreview,
  type ProjectEditorDraft,
  type ProjectSourceMode,
} from './ProjectEditorFormSections.tsx';
import { ProjectFeatureIntroSheet, useProjectFeatureIntroState } from './ProjectFeatureIntroSheet.tsx';
import { projectStore, useProjectStore } from './projectStore.ts';
import { extractPathBasename } from './worktreePathFolding.ts';
import './projects.css';

export {
  MAX_PROJECT_EXTRA_DIRS,
  mergeProjectExtraDir,
  sanitizeProjectFolderPreview,
  type ProjectSourceMode,
};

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

const SCP_GIT_URL_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;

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
  const { t } = useTranslation('routines');
  const previewIcon = draft.icon ?? autoIcon.meta?.icon ?? null;
  const fallbackName = t('projects.avatar.defaultProjectName');
  return (
    <>
      <div className="mbot-project-identity-row">
        <ProjectAvatar
          icon={previewIcon} name={draft.name || extractPathBasename(draft.rootPath) || fallbackName}
          seed={draft.rootPath || draft.name} size="lg" onClick={() => setPickerOpen((v) => !v)}
        />
        <div className="mbot-project-identity-row__fields">
          <label className="mbot-project-field__label">{t('projects.editor.nameLabel')}</label>
          <Input
            size="sm" value={draft.name}
            placeholder={mode === 'create' ? t('projects.editor.nameCreatePlaceholder') : t('projects.editor.nameEditPlaceholder')}
            aria-label={t('projects.editor.nameLabel')} data-testid="project-editor-name-input"
            onChange={(e) => onNameChange(e.target.value)}
          />
        </div>
      </div>
      {pickerOpen ? (
        <ProjectIconPickerPanel
          icon={previewIcon} projectName={draft.name || fallbackName} seed={draft.rootPath || draft.name}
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
          if (!merged) { onSetError(i18n.t('routines:projects.editor.extraDirDuplicateOrLimit')); return false; }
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
      else setError(i18n.t('routines:projects.editor.extraDirDuplicateOrLimit'));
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

function ProjectEditorFooter({
  mode, draft, saving, onClose, onSubmit,
}: {
  readonly mode: 'create' | 'edit';
  readonly draft: ProjectEditorDraft;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}) {
  const { t } = useTranslation(['routines', 'common']);
  const canSubmit = mode === 'edit'
    ? Boolean(draft.name.trim())
    : draft.source === 'clone' ? Boolean(draft.repositoryUrl.trim()) : Boolean(draft.name.trim() || draft.rootPath.trim());
  const submitLabel = saving
    ? (draft.source === 'clone' ? t('projects.editor.cloning') : t('projects.editor.saving'))
    : (mode === 'edit' ? t('projects.editor.saveSettings') : t('projects.editor.createProject'));
  return (
    <>
      <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
      <Button variant="cta" size="sm" disabled={!canSubmit || saving} onClick={onSubmit} data-testid="project-editor-submit-btn">
        {submitLabel}
      </Button>
    </>
  );
}

export function ProjectEditorDialog(props: ProjectEditorDialogProps) {
  const { t } = useTranslation('routines');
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
      <Dialog open={props.open} onClose={intro.dismissIntro} title={t('projects.intro.dialogTitle')} maxWidth="md">
        <ProjectFeatureIntroSheet onContinue={intro.advanceToForm} onDismiss={intro.dismissIntro} />
      </Dialog>
    );
  }
  const footer = (
    <ProjectEditorFooter
      mode={props.mode} draft={st.draft} saving={st.saving}
      onClose={props.onClose} onSubmit={() => void st.handleSubmit()}
    />
  );

  return (
    <>
      <Dialog open={props.open} onClose={props.onClose} title={props.mode === 'edit' ? t('projects.editor.editTitle') : t('projects.editor.createTitle')} maxWidth="md" footer={footer}>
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
        title={st.dirPickerTarget === 'extra' ? t('projects.editor.pickExtraDirTitle') : t('projects.editor.pickLocalDirTitle')}
        initialPath={st.dirPickerTarget === 'root' ? (st.draft.rootPath || projectState.defaultCreationRoot || undefined) : (st.draft.rootPath || undefined)}
        onClose={() => st.setDirPickerTarget(null)} onSelect={st.handleRootPicked}
      />
    </>
  );
}
