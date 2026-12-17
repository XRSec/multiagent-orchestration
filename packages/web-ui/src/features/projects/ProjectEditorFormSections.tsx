/**
 * Purpose: Modular form sections (SourceTargetSection, ExtraDirsField, ProjectPolicyFields) for ProjectEditorDialog.
 * Context: Extracted from ProjectEditorDialog.tsx to keep dialog comfortably under 485 lines while supporting bilingual i18n.
 * Exports/Usage: Export ProjectSourceMode, ProjectEditorDraft, MAX_PROJECT_EXTRA_DIRS, sanitizeProjectFolderPreview, mergeProjectExtraDir, SourceTargetSection, ExtraDirsField, ProjectPolicyFields.
 * Prerequisites: React 19, lucide-react, react-i18next, ../../components/ui/index.ts, ./worktreePathFolding.ts.
 */
import { useState, type Dispatch, type SetStateAction } from 'react';
import { FolderOpen, GitBranch, Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Input, SegmentedControl, Switch, Textarea } from '../../components/ui/index.ts';
import { normalizeProjectPath } from './worktreePathFolding.ts';

export type ProjectSourceMode = 'local' | 'clone';
export const MAX_PROJECT_EXTRA_DIRS = 10;

export interface ProjectEditorDraft {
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

function renderHintWithCode(template: string, codeText: string) {
  const [prefix, suffix = ''] = template.split('__CODE_SLOT__');
  return <>{prefix}<code>{codeText}</code>{suffix}</>;
}

export function SourceTargetSection({
  mode, source, rootPath, repositoryUrl, name, defaultCreationRoot,
  onSourceChange, onRootPathChange, onRepoUrlChange, onPickFolder,
}: {
  readonly mode: 'create' | 'edit'; readonly source: ProjectSourceMode; readonly rootPath: string;
  readonly repositoryUrl: string; readonly name: string; readonly defaultCreationRoot: string;
  readonly onSourceChange: (next: ProjectSourceMode) => void; readonly onRootPathChange: (next: string) => void;
  readonly onRepoUrlChange: (next: string) => void; readonly onPickFolder: () => void;
}) {
  const { t } = useTranslation('routines');
  if (mode === 'edit') {
    return (
      <div className="mbot-project-field">
        <label className="mbot-project-field__label">{t('projects.editor.rootPathLabel')}</label>
        <div className="mbot-project-readonly-path" title={rootPath}>{rootPath}</div>
      </div>
    );
  }
  const sourceOptions: ReadonlyArray<{ value: ProjectSourceMode; label: string }> = [
    { value: 'local', label: t('projects.editor.sourceLocal') },
    { value: 'clone', label: t('projects.editor.sourceClone') },
  ];
  const previewDest = `${defaultCreationRoot || '~/Projects'}/${sanitizeProjectFolderPreview(name)}`;
  return (
    <div className="mbot-project-field">
      <SegmentedControl options={sourceOptions} value={source} onChange={onSourceChange} size="sm" fullWidth ariaLabel={t('projects.editor.sourceAria')} />
      {source === 'local' ? (
        <>
          <div className="mbot-project-path-row">
            <Input size="sm" value={rootPath} placeholder={t('projects.editor.localRootPlaceholder')} aria-label={t('projects.editor.localRootAria')} data-testid="project-editor-root-input" onChange={(e) => onRootPathChange(e.target.value)} />
            <Button variant="secondary" size="sm" onClick={onPickFolder} data-testid="project-editor-browse-btn">
              <FolderOpen size={13} aria-hidden="true" />
              <span>{t('projects.editor.browseWithEllipsis')}</span>
            </Button>
          </div>
          {!rootPath.trim() ? <p className="mbot-project-field__hint">{renderHintWithCode(t('projects.editor.autoCreateHint', { path: '__CODE_SLOT__' }), previewDest)}</p> : null}
        </>
      ) : (
        <>
          <Input size="sm" value={repositoryUrl} placeholder={t('projects.editor.repoUrlPlaceholder')} aria-label={t('projects.editor.repoUrlAria')} data-testid="project-editor-repo-url-input" onChange={(e) => onRepoUrlChange(e.target.value)} />
          <p className="mbot-project-field__hint">{renderHintWithCode(t('projects.editor.cloneHint', { path: '__CODE_SLOT__' }), previewDest)}</p>
        </>
      )}
    </div>
  );
}

export function ExtraDirsField({
  extraDirs, primaryRoot, onAddDir, onRemoveDir, onPickExtraDir,
}: {
  readonly extraDirs: readonly string[];
  readonly primaryRoot: string;
  readonly onAddDir: (dir: string) => boolean;
  readonly onRemoveDir: (dir: string) => void;
  readonly onPickExtraDir: () => void;
}) {
  const { t } = useTranslation('routines');
  const [draft, setDraft] = useState('');
  const atLimit = extraDirs.length >= MAX_PROJECT_EXTRA_DIRS;
  const applyDraft = () => { if (draft.trim() && onAddDir(draft)) setDraft(''); };
  return (
    <div className="mbot-project-field">
      <div className="mbot-project-field__head">
        <label className="mbot-project-field__label">{t('projects.editor.extraDirsLabel')}</label>
        <span className="mbot-project-field__meta">{extraDirs.length}/{MAX_PROJECT_EXTRA_DIRS}</span>
      </div>
      {extraDirs.length > 0 ? (
        <div className="mbot-project-extra-list">
          {extraDirs.map((dir) => (
            <div key={dir} className="mbot-project-extra-chip">
              <span className="mbot-project-extra-chip__text" title={dir}>{dir}</span>
              <button type="button" className="mbot-project-extra-chip__remove" aria-label={t('projects.editor.removeExtraDirAria', { dir })} onClick={() => onRemoveDir(dir)}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="mbot-project-path-row">
        <Input
          size="sm" value={draft} disabled={atLimit} placeholder={t('projects.editor.extraDirPlaceholder')} aria-label={t('projects.editor.addExtraDirAria')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyDraft(); } }}
        />
        <Button variant="secondary" size="sm" disabled={atLimit} onClick={onPickExtraDir}>{t('projects.editor.browse')}</Button>
        <Button variant="secondary" size="sm" disabled={atLimit || !draft.trim() || !mergeProjectExtraDir(extraDirs, draft, primaryRoot)} onClick={applyDraft}>
          <Plus size={13} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function ProjectPolicyFields({
  draft, setDraft,
}: {
  readonly draft: ProjectEditorDraft;
  readonly setDraft: Dispatch<SetStateAction<ProjectEditorDraft>>;
}) {
  const { t } = useTranslation('routines');
  return (
    <>
      <div className="mbot-project-field">
        <label className="mbot-project-field__label">{t('projects.editor.instructionsLabel')}</label>
        <Textarea
          value={draft.instructions} rows={2} placeholder={t('projects.editor.instructionsPlaceholder')}
          aria-label={t('projects.editor.instructionsAria')} onChange={(e) => setDraft((d) => ({ ...d, instructions: e.target.value }))}
        />
      </div>
      <div className="mbot-project-worktree-policy">
        <Switch
          checked={draft.worktreeEnabled}
          onCheckedChange={(checked) => setDraft((d) => ({ ...d, worktreeEnabled: checked }))}
          label={t('projects.editor.worktreeSwitchLabel')} data-testid="project-editor-worktree-switch"
        />
        {draft.worktreeEnabled ? (
          <div className="mbot-project-branch-row">
            <GitBranch size={13} aria-hidden="true" />
            <Input
              size="sm" value={draft.defaultBaseBranch} placeholder={t('projects.editor.defaultBaseBranchPlaceholder')}
              aria-label={t('projects.editor.defaultBaseBranchAria')} onChange={(e) => setDraft((d) => ({ ...d, defaultBaseBranch: e.target.value }))}
            />
          </div>
        ) : null}
      </div>
    </>
  );
}
