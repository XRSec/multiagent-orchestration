/**
 * Purpose: Cindy ConnectionForm-inspired create/edit/import form for custom Claude Code providers.
 * Context: Renders primary credentials, searchable model toggles, advanced options accordion, or dedicated local/env import mode.
 * Exports/Usage: Export ClaudeProviderEditor and ClaudeProviderEditorProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./claudeProviderModel.ts, ./claudeProviderActions.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  FileCode2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { Badge, Button, Input, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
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
import { ClaudeModelsToggleList } from './ClaudeProviderModelsSection.tsx';
import { ClaudeModelSlotsTable } from './CustomProviderConfigForm.tsx';
import { parseClaudeEnvSnippet, type ClaudeEnvParseResult } from './tokenAutocomplete.ts';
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

function EditorTopBar({
  mode,
  harness,
  profileName,
  isActiveProfile,
  busy,
  onBack,
}: {
  readonly mode: 'create' | 'edit' | 'import';
  readonly harness?: ProviderCreateHarness;
  readonly profileName?: string;
  readonly isActiveProfile: boolean;
  readonly busy: boolean;
  readonly onBack?: () => void;
}) {
  const title =
    mode === 'import'
      ? '从本地应用导入'
      : mode === 'edit'
        ? `编辑供应商 · ${profileName ?? ''}`
        : '添加供应商';
  const badgeText =
    mode === 'import'
      ? 'Claude Code · 本地扫描'
      : harness === 'agy'
        ? 'Antigravity · Gemini 协议'
        : mode === 'create'
          ? 'Claude Code · Anthropic 协议'
          : 'Claude Code · 自定义';
  return (
    <div className="mbot-cp-editor__head">
      <div className="mbot-cp-editor__title-row">
        {onBack ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onBack}>
            <ArrowLeft size={13} />
            <span>返回</span>
          </Button>
        ) : null}
        <span className="mbot-cp-editor__title">{title}</span>
      </div>
      <div className="mbot-cp-editor__badges">
        <Badge tone="neutral" size="xs">{badgeText}</Badge>
        {isActiveProfile ? (
          <Badge tone="ok" size="xs"><CheckCircle2 size={10} /><span>使用中</span></Badge>
        ) : null}
      </div>
    </div>
  );
}

function PrimaryCredentialsFields({
  draft,
  showSecrets,
  onToggleSecrets,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly showSecrets: boolean;
  readonly onToggleSecrets: () => void;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">名称 *</span>
        <Input size="sm" value={draft.name} placeholder="例如 我的 Claude 中转" onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">Base URL *</span>
        <Input size="sm" value={draft.baseUrl} placeholder="https://api.example.com" onChange={(e) => onPatch({ baseUrl: e.target.value })} />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">API Key / Auth Token</span>
        <Input
          size="sm"
          type={showSecrets ? 'text' : 'password'}
          value={draft.authToken}
          placeholder="sk-ant-... 或 Bearer Token"
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleSecrets} aria-label={showSecrets ? '隐藏凭证' : '显示凭证'}>
              {showSecrets ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          )}
          onChange={(e) => onPatch({ authToken: e.target.value })}
        />
      </label>
    </div>
  );
}

function AdvancedOptionsAccordion({
  draft,
  showSecrets,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly showSecrets: boolean;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>高级选项（模型槽位映射 · Headers · 备用 Key）</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <div className="mbot-cp-form-grid">
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">备用 Key（ANTHROPIC_API_KEY，可选）</span>
            <Input size="sm" type={showSecrets ? 'text' : 'password'} value={draft.apiKey} placeholder="留空则复用主 Token" onChange={(e) => onPatch({ apiKey: e.target.value })} />
          </label>
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">站点链接（可选）</span>
            <Input size="sm" value={draft.websiteUrl} placeholder="https://console.example.com" onChange={(e) => onPatch({ websiteUrl: e.target.value })} />
          </label>
          <label className="mbot-cp-field mbot-cp-field--full">
            <span className="mbot-cp-field__label">自定义请求头（每行 Header: Value）</span>
            <Textarea rows={2} value={draft.customHeadersText} placeholder="X-Tenant-Id: my-org" style={{ minHeight: 54, fontFamily: 'var(--font-mono)', fontSize: 12 }} onChange={(e) => onPatch({ customHeadersText: e.target.value })} />
          </label>
        </div>
        <ClaudeModelSlotsTable draft={draft} onPatch={onPatch} />
      </div>
    </details>
  );
}

function LocalClaudeProvidersStrip({
  busy,
  actionLabel = '一键导入',
  onApplyProvider,
  onRescan,
}: {
  readonly busy: boolean;
  readonly actionLabel?: string;
  readonly onApplyProvider: (id: string, name: string) => void;
  readonly onRescan: () => void;
}) {
  const providers = useDaemonStore((s) => s.claudeLocalProviders);
  return (
    <div className="mbot-eng-providers">
      <div className="mbot-eng-providers__head">
        <span>本机已发现配置 (cc-switch / ~/.claude/settings.json)</span>
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onRescan}><RefreshCw size={11} /><span>扫描本机</span></Button>
      </div>
      {providers.length === 0 ? (
        <div className="mbot-eng-providers__empty">暂未发现额外本机预设，可点击右侧扫描或在下方粘贴环境变量片段。</div>
      ) : (
        <div className="mbot-eng-providers__list">
          {providers.map((p) => (
            <div key={p.id} className="mbot-eng-provider-chip">
              <div className="mbot-eng-provider-chip__info">
                <span className="mbot-eng-provider-chip__name">{p.name}</span>
                <Badge tone="outline" size="xs" mono>{p.source}</Badge>
                <span className="mbot-eng-provider-chip__url">{p.baseUrl}</span>
                {p.maskedCredential ? <code className="mbot-eng-provider-chip__key">{p.maskedCredential}</code> : null}
              </div>
              <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={() => onApplyProvider(p.id, p.name)}>{actionLabel}</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SnippetPreviewBanner({ preview }: { readonly preview: ClaudeEnvParseResult | null }) {
  if (!preview) return null;
  if (!preview.valid) return <div className="mbot-eng-preview mbot-eng-preview--err">{preview.error}</div>;
  return (
    <div className="mbot-eng-preview mbot-eng-preview--ok">
      <div className="mbot-eng-preview__row">
        <Badge tone="ok" size="xs"><CheckCircle2 size={10} /><span>配置解析成功</span></Badge>
        {preview.baseUrl ? <code className="mbot-eng-preview__mono">URL: {preview.baseUrl}</code> : null}
        {preview.maskedApiKey ? <code className="mbot-eng-preview__mono">Key: {preview.maskedApiKey}</code> : null}
        {preview.model ? <Badge tone="neutral" size="xs" mono>{preview.model}</Badge> : null}
      </div>
    </div>
  );
}

function SnippetImportBox({
  busy,
  onFillDraft,
  onDirectApplySnippet,
}: {
  readonly busy: boolean;
  readonly onFillDraft: (rawSnippet: string) => void;
  readonly onDirectApplySnippet: (rawSnippet: string) => Promise<void>;
}) {
  const [snippet, setSnippet] = useState('');
  const preview = useMemo(() => (snippet.trim() ? parseClaudeEnvSnippet(snippet) : null), [snippet]);

  return (
    <div className="mbot-cp-section">
      <span className="mbot-cp-section__title">粘贴环境变量或 settings.json 片段</span>
      <Textarea rows={4} value={snippet} placeholder="粘贴 export ANTHROPIC_AUTH_TOKEN=... / ANTHROPIC_BASE_URL=... 或 settings.json 片段" aria-label="Claude 环境变量或 JSON 配置输入框" style={{ minHeight: 84, fontFamily: 'var(--font-mono)', fontSize: 12 }} onChange={(e) => setSnippet(e.target.value)} />
      <SnippetPreviewBanner preview={preview} />
      <div className="mbot-cp-accordion__actions">
        <Button type="button" variant="secondary" size="sm" disabled={busy || !preview || !preview.valid} onClick={() => { onFillDraft(snippet); setSnippet(''); }}>
          <Sparkles size={12} /><span>填充到新建表单</span>
        </Button>
        <Button type="button" variant="cta" size="sm" disabled={busy || !preview || !preview.valid} onClick={() => void onDirectApplySnippet(snippet).then(() => setSnippet(''))}>
          <Upload size={12} /><span>直接应用环境变量</span>
        </Button>
      </div>
    </div>
  );
}

function ImportConfigAccordion({
  busy,
  onApplyLocalProvider,
  onRescanLocal,
  onFillDraft,
  onDirectApplySnippet,
}: {
  readonly busy: boolean;
  readonly onApplyLocalProvider: (id: string, name: string) => void;
  readonly onRescanLocal: () => void;
  readonly onFillDraft: (rawSnippet: string) => void;
  readonly onDirectApplySnippet: (rawSnippet: string) => Promise<void>;
}) {
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <FileCode2 size={13} />
        <span>从本机配置或环境变量导入</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <LocalClaudeProvidersStrip busy={busy} actionLabel="一键填充" onApplyProvider={onApplyLocalProvider} onRescan={onRescanLocal} />
        <SnippetImportBox busy={busy} onFillDraft={onFillDraft} onDirectApplySnippet={onDirectApplySnippet} />
      </div>
    </details>
  );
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

function EditorFooterBar({
  canDelete,
  saving,
  fetching,
  onCancel,
  onDelete,
  onSaveAndActivate,
}: {
  readonly canDelete: boolean;
  readonly saving: boolean;
  readonly fetching: boolean;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
  readonly onSaveAndActivate: () => void;
}) {
  return (
    <div className={`mbot-cp-editor__actions${canDelete ? ' mbot-cp-editor__actions--split' : ''}`}>
      {canDelete ? (
        <Button type="button" variant="danger" size="sm" disabled={saving || fetching} onClick={onDelete}>
          <Trash2 size={13} /><span>删除</span>
        </Button>
      ) : null}
      <div className="mbot-cp-editor__actions-right">
        <Button type="button" variant="ghost" size="sm" disabled={saving || fetching} onClick={onCancel}>
          取消
        </Button>
        <Button type="button" variant="cta" size="sm" loading={saving} disabled={fetching} onClick={onSaveAndActivate}>
          <CheckCircle2 size={13} /><span>保存并激活</span>
        </Button>
      </div>
    </div>
  );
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
  return (
    <div className="mbot-cp-editor" aria-label="从本地应用导入供应商">
      <EditorTopBar mode="import" isActiveProfile={false} busy={editor.saving} onBack={props.onBack} />
      <LocalClaudeProvidersStrip busy={editor.saving} actionLabel="一键导入" onApplyProvider={(id, name) => void editor.handleApplyLocal(id, name)} onRescan={() => void daemonStore.fetchClaudeLocalProviders().catch(() => null)} />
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
          <Button type="button" variant="ghost" size="sm" disabled={editor.saving} onClick={closeEditor}>取消</Button>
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
  const locked = editor.saving || editor.fetching;
  return (
    <div className="mbot-cp-editor" aria-label="Claude 自定义供应商编辑器">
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
          onFillDraft={(raw) => { editor.setDraft((prev) => applySnippetToClaudeDraft(prev, raw)); editor.setFeedback({ tone: 'ok', text: '已填充环境变量配置，可继续拉取模型或保存并激活。' }); }}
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
      <div className="mbot-cp-editor" aria-label="Antigravity Gemini API 供应商编辑器">
        <EditorTopBar mode="create" harness="agy" isActiveProfile={false} busy={false} onBack={props.onBack} />
        <ProviderHarnessSelectorBar harness="agy" onChange={setCreateHarness} />
        <AgyApiProviderEditor embedded editingProfile={null} onCancel={closeEditor} onSaved={(saved) => props.onAgySaved?.(saved)} />
      </div>
    );
  }
  return <ClaudeFormEditorBody props={props} resolvedMode={resolvedMode} createHarness={createHarness} setCreateHarness={setCreateHarness} showSecrets={showSecrets} setShowSecrets={setShowSecrets} editor={editor} closeEditor={closeEditor} />;
}
