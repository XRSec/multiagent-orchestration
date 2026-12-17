/**
 * Purpose: Cindy ConnectionForm-inspired create/edit/import form for custom Claude Code providers.
 * Context: Renders primary credentials, searchable model toggles, advanced options accordion, or dedicated local/env import mode.
 * Exports/Usage: Export ClaudeProviderEditor and ClaudeProviderEditorProps.
 * Prerequisites: React 19, react-i18next, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./claudeProviderModel.ts, ./claudeProviderActions.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { AgyApiProviderProfile, ClaudeProviderProfile } from '../../types/index.ts';
import {
  AgyApiProviderEditor,
  ProviderHarnessSelectorBar,
  type ProviderCreateHarness,
} from './AgyApiProviderEditor.tsx';
import {
  applyDirectSnippetConfig,
  applyLocalProviderToDraft,
  deleteProviderProfile,
  fetchClaudeModelsForDraft,
  saveAndActivateDraft,
  type EditorFeedback,
} from './claudeProviderActions.ts';
import {
  applySnippetToClaudeDraft,
  createEmptyClaudeProviderDraft,
  profileToClaudeProviderDraft,
  type ClaudeProviderDraft,
} from './claudeProviderModel.ts';
import {
  AdvancedOptionsAccordion,
  EditorFooterBar,
  EditorTopBar,
  ImportConfigAccordion,
  LocalClaudeProvidersStrip,
  PrimaryCredentialsFields,
  SnippetImportBox,
} from './ClaudeProviderEditorSections.tsx';
import { ClaudeModelsToggleList } from './ClaudeProviderModelsSection.tsx';
import './claudeProvider.css';

export interface ClaudeProviderEditorProps {
  readonly mode?: 'create' | 'edit' | 'import';
  readonly initialHarness?: ProviderCreateHarness;
  readonly editingProfile: ClaudeProviderProfile | null;
  readonly isActiveProfile: boolean;
  readonly initialSnippet?: string | null;
  readonly onBack?: () => void;
  readonly onCancel?: () => void;
  readonly onSaved?: (profile: ClaudeProviderProfile, activated: boolean) => void;
  readonly onAgySaved?: (profile: AgyApiProviderProfile) => void;
  readonly onDeleted?: (profile: ClaudeProviderProfile) => void;
  readonly onImported?: (profile: ClaudeProviderProfile) => void;
  readonly onFillCreateFromImport?: (rawSnippet: string) => void;
  readonly onDirectApplied?: (activeProviderId: string | null) => void;
}

function buildInitialDraft(
  editingProfile: ClaudeProviderProfile | null,
  initialSnippet?: string | null,
): ClaudeProviderDraft {
  const base = editingProfile
    ? profileToClaudeProviderDraft(editingProfile)
    : createEmptyClaudeProviderDraft('custom');
  return initialSnippet?.trim() ? applySnippetToClaudeDraft(base, initialSnippet) : base;
}

function useClaudeProviderEditorState(props: ClaudeProviderEditorProps) {
  const [draft, setDraft] = useState<ClaudeProviderDraft>(() =>
    buildInitialDraft(props.editingProfile, props.initialSnippet),
  );
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<EditorFeedback>(null);

  useEffect(() => {
    setDraft(buildInitialDraft(props.editingProfile, props.initialSnippet));
    setFeedback(null);
  }, [props.editingProfile, props.initialSnippet, props.mode]);

  const patchDraft = (patch: Partial<ClaudeProviderDraft>): void => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setFeedback(null);
  };

  return {
    draft, setDraft, fetching, saving, feedback, setFeedback, patchDraft,
    handleFetchModels: () => fetchClaudeModelsForDraft(draft, setDraft, setFetching, setFeedback),
    handleSaveAndActivate: () => saveAndActivateDraft(draft, setSaving, setFeedback, props.onSaved),
    handleDelete: () => (props.editingProfile ? deleteProviderProfile(props.editingProfile, setSaving, setFeedback, props.onDeleted) : Promise.resolve()),
    handleApplyLocal: (id: string, name: string) => applyLocalProviderToDraft(id, name, setDraft, setSaving, setFeedback, props.onImported),
    handleDirectSnippet: (raw: string) => applyDirectSnippetConfig(raw, setSaving, setFeedback, props.onDirectApplied),
  };
}

function ImportModeEditorView({
  props,
  editor,
  closeEditor,
}: {
  readonly props: ClaudeProviderEditorProps;
  readonly editor: ReturnType<typeof useClaudeProviderEditorState>;
  readonly closeEditor?: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-editor" aria-label={t('claude.editor.importViewAria')}>
      <EditorTopBar mode="import" isActiveProfile={false} busy={editor.saving} onBack={props.onBack} />
      <LocalClaudeProvidersStrip busy={editor.saving} actionLabel={t('claude.editor.oneClickImport')} onApplyProvider={(id, name) => void editor.handleApplyLocal(id, name)} onRescan={() => void daemonStore.fetchClaudeLocalProviders().catch(() => null)} />
      <SnippetImportBox
        busy={editor.saving}
        onFillDraft={(raw) => {
          if (props.onFillCreateFromImport) { props.onFillCreateFromImport(raw); return; }
          editor.setDraft((prev) => applySnippetToClaudeDraft(prev, raw));
        }}
        onDirectApplySnippet={editor.handleDirectSnippet}
      />
      {editor.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${editor.feedback.tone}`}>{editor.feedback.text}</div> : null}
      {closeEditor ? (
        <div className="mbot-cp-editor__actions">
          <Button type="button" variant="ghost" size="sm" disabled={editor.saving} onClick={closeEditor}>{t('common.actions.cancel')}</Button>
        </div>
      ) : null}
    </div>
  );
}

function ClaudeFormEditorBody({
  props,
  resolvedMode,
  createHarness,
  setCreateHarness,
  showSecrets,
  setShowSecrets,
  editor,
  closeEditor,
}: {
  readonly props: ClaudeProviderEditorProps;
  readonly resolvedMode: 'create' | 'edit';
  readonly createHarness: ProviderCreateHarness;
  readonly setCreateHarness: (h: ProviderCreateHarness) => void;
  readonly showSecrets: boolean;
  readonly setShowSecrets: (fn: (v: boolean) => boolean) => void;
  readonly editor: ReturnType<typeof useClaudeProviderEditorState>;
  readonly closeEditor?: () => void;
}) {
  const { t } = useTranslation('providers');
  const locked = editor.saving || editor.fetching;
  return (
    <div className="mbot-cp-editor" aria-label={t('claude.editor.claudeEditorAria')}>
      <EditorTopBar mode={resolvedMode} harness={resolvedMode === 'create' ? createHarness : undefined} profileName={props.editingProfile?.name} isActiveProfile={props.isActiveProfile} busy={locked} onBack={props.onBack} />
      {resolvedMode === 'create' ? <ProviderHarnessSelectorBar harness={createHarness} disabled={locked} onChange={setCreateHarness} /> : null}
      <PrimaryCredentialsFields draft={editor.draft} showSecrets={showSecrets} onToggleSecrets={() => setShowSecrets((v) => !v)} onPatch={editor.patchDraft} />
      <ClaudeModelsToggleList models={editor.draft.models} fetching={editor.fetching} busy={editor.saving} onFetchModels={() => void editor.handleFetchModels()} onChangeModels={(models) => editor.patchDraft({ models })} />
      <AdvancedOptionsAccordion draft={editor.draft} showSecrets={showSecrets} onPatch={editor.patchDraft} />
      {resolvedMode === 'edit' ? (
        <ImportConfigAccordion
          busy={locked}
          onApplyLocalProvider={(id, name) => void editor.handleApplyLocal(id, name)}
          onRescanLocal={() => void daemonStore.fetchClaudeLocalProviders().catch(() => null)}
          onFillDraft={(raw) => { editor.setDraft((prev) => applySnippetToClaudeDraft(prev, raw)); editor.setFeedback({ tone: 'ok', text: t('claude.editor.filledSnippetFeedback') }); }}
          onDirectApplySnippet={editor.handleDirectSnippet}
        />
      ) : null}
      {editor.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${editor.feedback.tone}`}>{editor.feedback.text}</div> : null}
      <EditorFooterBar
        canDelete={resolvedMode === 'edit' && Boolean(props.editingProfile)}
        saving={editor.saving}
        fetching={editor.fetching}
        onCancel={closeEditor ?? (() => undefined)}
        onDelete={() => void editor.handleDelete()}
        onSaveAndActivate={() => void editor.handleSaveAndActivate()}
      />
    </div>
  );
}

export function ClaudeProviderEditor(props: ClaudeProviderEditorProps) {
  const { t } = useTranslation('providers');
  const [showSecrets, setShowSecrets] = useState(false);
  const [createHarness, setCreateHarness] = useState<ProviderCreateHarness>(props.initialHarness ?? 'claude-code');
  const editor = useClaudeProviderEditorState(props);
  const resolvedMode: 'create' | 'edit' | 'import' = props.mode ?? (props.editingProfile ? 'edit' : 'create');
  const closeEditor = props.onCancel ?? props.onBack;

  useEffect(() => {
    setShowSecrets(false);
    setCreateHarness(props.initialHarness ?? 'claude-code');
  }, [props.editingProfile, props.initialSnippet, props.mode, props.initialHarness]);

  if (resolvedMode === 'import') return <ImportModeEditorView props={props} editor={editor} closeEditor={closeEditor} />;
  if (resolvedMode === 'create' && createHarness === 'agy') {
    return (
      <div className="mbot-cp-editor" aria-label={t('claude.editor.agyEditorAria')}>
        <EditorTopBar mode="create" harness="agy" isActiveProfile={false} busy={false} onBack={props.onBack} />
        <ProviderHarnessSelectorBar harness="agy" onChange={setCreateHarness} />
        <AgyApiProviderEditor embedded editingProfile={null} onCancel={closeEditor} onSaved={(saved) => props.onAgySaved?.(saved)} />
      </div>
    );
  }
  return <ClaudeFormEditorBody props={props} resolvedMode={resolvedMode} createHarness={createHarness} setCreateHarness={setCreateHarness} showSecrets={showSecrets} setShowSecrets={setShowSecrets} editor={editor} closeEditor={closeEditor} />;
}
