/**
 * Purpose: Extracted sub-sections (top bar, credentials, advanced options, local/env import strips, and footer) for ClaudeProviderEditor.
 * Context: Keeps ClaudeProviderEditor.tsx well under 500 lines while using react-i18next 'providers' namespace.
 * Exports/Usage: Export EditorTopBar, PrimaryCredentialsFields, AdvancedOptionsAccordion, LocalClaudeProvidersStrip, SnippetImportBox, ImportConfigAccordion, EditorFooterBar.
 * Prerequisites: React 19, lucide-react, react-i18next, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./tokenAutocomplete.ts.
 */
import { useMemo, useState } from 'react';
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
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Textarea } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ProviderCreateHarness } from './AgyApiProviderEditor.tsx';
import type { ClaudeProviderDraft } from './claudeProviderModel.ts';
import { ClaudeModelSlotsTable } from './CustomProviderConfigForm.tsx';
import { parseClaudeEnvSnippet, type ClaudeEnvParseResult } from './tokenAutocomplete.ts';

export function EditorTopBar({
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
  const { t } = useTranslation('providers');
  const title =
    mode === 'import'
      ? t('claude.editor.importTitle')
      : mode === 'edit'
        ? t('claude.editor.editTitle', { name: profileName ?? '' })
        : t('claude.editor.createTitle');
  const badgeText =
    mode === 'import'
      ? t('claude.editor.badgeLocalScan')
      : harness === 'agy'
        ? t('claude.editor.badgeAgy')
        : mode === 'create'
          ? t('claude.editor.badgeClaude')
          : t('claude.editor.badgeCustom');
  return (
    <div className="mbot-cp-editor__head">
      <div className="mbot-cp-editor__title-row">
        {onBack ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onBack}>
            <ArrowLeft size={13} />
            <span>{t('common.actions.back')}</span>
          </Button>
        ) : null}
        <span className="mbot-cp-editor__title">{title}</span>
      </div>
      <div className="mbot-cp-editor__badges">
        <Badge tone="neutral" size="xs">{badgeText}</Badge>
        {isActiveProfile ? (
          <Badge tone="ok" size="xs"><CheckCircle2 size={10} /><span>{t('common.status.active')}</span></Badge>
        ) : null}
      </div>
    </div>
  );
}

export function PrimaryCredentialsFields({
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
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('claude.editor.nameLabel')}</span>
        <Input size="sm" value={draft.name} placeholder={t('claude.editor.namePlaceholder')} onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('claude.editor.baseUrlLabel')}</span>
        <Input size="sm" value={draft.baseUrl} placeholder={t('claude.editor.baseUrlPlaceholder')} onChange={(e) => onPatch({ baseUrl: e.target.value })} />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">{t('claude.editor.credentialLabel')}</span>
        <Input
          size="sm"
          type={showSecrets ? 'text' : 'password'}
          value={draft.authToken}
          placeholder={t('claude.editor.credentialPlaceholder')}
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleSecrets} aria-label={showSecrets ? t('claude.editor.hideCredentialAria') : t('claude.editor.showCredentialAria')}>
              {showSecrets ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          )}
          onChange={(e) => onPatch({ authToken: e.target.value })}
        />
      </label>
    </div>
  );
}

export function AdvancedOptionsAccordion({
  draft,
  showSecrets,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly showSecrets: boolean;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>{t('claude.editor.advancedSummary')}</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <div className="mbot-cp-form-grid">
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">{t('claude.editor.fallbackKeyLabel')}</span>
            <Input size="sm" type={showSecrets ? 'text' : 'password'} value={draft.apiKey} placeholder={t('claude.editor.fallbackKeyPlaceholder')} onChange={(e) => onPatch({ apiKey: e.target.value })} />
          </label>
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">{t('claude.editor.websiteLabel')}</span>
            <Input size="sm" value={draft.websiteUrl} placeholder={t('claude.editor.websitePlaceholder')} onChange={(e) => onPatch({ websiteUrl: e.target.value })} />
          </label>
          <label className="mbot-cp-field mbot-cp-field--full">
            <span className="mbot-cp-field__label">{t('claude.editor.headersLabel')}</span>
            <Textarea rows={2} value={draft.customHeadersText} placeholder="X-Tenant-Id: my-org" style={{ minHeight: 54, fontFamily: 'var(--font-mono)', fontSize: 12 }} onChange={(e) => onPatch({ customHeadersText: e.target.value })} />
          </label>
        </div>
        <ClaudeModelSlotsTable draft={draft} onPatch={onPatch} />
      </div>
    </details>
  );
}

export function LocalClaudeProvidersStrip({
  busy,
  actionLabel,
  onApplyProvider,
  onRescan,
}: {
  readonly busy: boolean;
  readonly actionLabel?: string;
  readonly onApplyProvider: (id: string, name: string) => void;
  readonly onRescan: () => void;
}) {
  const { t } = useTranslation('providers');
  const providers = useDaemonStore((s) => s.claudeLocalProviders);
  const resolvedActionLabel = actionLabel ?? t('claude.editor.oneClickImport');
  return (
    <div className="mbot-eng-providers">
      <div className="mbot-eng-providers__head">
        <span>{t('claude.editor.localDiscoveredTitle')}</span>
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onRescan}><RefreshCw size={11} /><span>{t('claude.editor.scanLocal')}</span></Button>
      </div>
      {providers.length === 0 ? (
        <div className="mbot-eng-providers__empty">{t('claude.editor.noLocalPresets')}</div>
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
              <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={() => onApplyProvider(p.id, p.name)}>{resolvedActionLabel}</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SnippetPreviewBanner({ preview }: { readonly preview: ClaudeEnvParseResult | null }) {
  const { t } = useTranslation('providers');
  if (!preview) return null;
  if (!preview.valid) return <div className="mbot-eng-preview mbot-eng-preview--err">{preview.error}</div>;
  return (
    <div className="mbot-eng-preview mbot-eng-preview--ok">
      <div className="mbot-eng-preview__row">
        <Badge tone="ok" size="xs"><CheckCircle2 size={10} /><span>{t('claude.editor.snippetParsedOk')}</span></Badge>
        {preview.baseUrl ? <code className="mbot-eng-preview__mono">URL: {preview.baseUrl}</code> : null}
        {preview.maskedApiKey ? <code className="mbot-eng-preview__mono">Key: {preview.maskedApiKey}</code> : null}
        {preview.model ? <Badge tone="neutral" size="xs" mono>{preview.model}</Badge> : null}
      </div>
    </div>
  );
}

export function SnippetImportBox({
  busy,
  onFillDraft,
  onDirectApplySnippet,
}: {
  readonly busy: boolean;
  readonly onFillDraft: (rawSnippet: string) => void;
  readonly onDirectApplySnippet: (rawSnippet: string) => Promise<void>;
}) {
  const { t } = useTranslation('providers');
  const [snippet, setSnippet] = useState('');
  const preview = useMemo(() => (snippet.trim() ? parseClaudeEnvSnippet(snippet) : null), [snippet]);

  return (
    <div className="mbot-cp-section">
      <span className="mbot-cp-section__title">{t('claude.editor.snippetTitle')}</span>
      <Textarea rows={4} value={snippet} placeholder={t('claude.editor.snippetPlaceholder')} aria-label={t('claude.editor.snippetInputAria')} style={{ minHeight: 84, fontFamily: 'var(--font-mono)', fontSize: 12 }} onChange={(e) => setSnippet(e.target.value)} />
      <SnippetPreviewBanner preview={preview} />
      <div className="mbot-cp-accordion__actions">
        <Button type="button" variant="secondary" size="sm" disabled={busy || !preview || !preview.valid} onClick={() => { onFillDraft(snippet); setSnippet(''); }}>
          <Sparkles size={12} /><span>{t('claude.editor.fillCreateForm')}</span>
        </Button>
        <Button type="button" variant="cta" size="sm" disabled={busy || !preview || !preview.valid} onClick={() => void onDirectApplySnippet(snippet).then(() => setSnippet(''))}>
          <Upload size={12} /><span>{t('claude.editor.applyDirectEnv')}</span>
        </Button>
      </div>
    </div>
  );
}

export function ImportConfigAccordion({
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
  const { t } = useTranslation('providers');
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <FileCode2 size={13} />
        <span>{t('claude.editor.importAccordionSummary')}</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <LocalClaudeProvidersStrip busy={busy} actionLabel={t('claude.editor.oneClickFill')} onApplyProvider={onApplyLocalProvider} onRescan={onRescanLocal} />
        <SnippetImportBox busy={busy} onFillDraft={onFillDraft} onDirectApplySnippet={onDirectApplySnippet} />
      </div>
    </details>
  );
}

export function EditorFooterBar({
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
  const { t } = useTranslation('providers');
  return (
    <div className={`mbot-cp-editor__actions${canDelete ? ' mbot-cp-editor__actions--split' : ''}`}>
      {canDelete ? (
        <Button type="button" variant="danger" size="sm" disabled={saving || fetching} onClick={onDelete}>
          <Trash2 size={13} /><span>{t('common.actions.delete')}</span>
        </Button>
      ) : null}
      <div className="mbot-cp-editor__actions-right">
        <Button type="button" variant="ghost" size="sm" disabled={saving || fetching} onClick={onCancel}>
          {t('common.actions.cancel')}
        </Button>
        <Button type="button" variant="cta" size="sm" loading={saving} disabled={fetching} onClick={onSaveAndActivate}>
          <CheckCircle2 size={13} /><span>{t('common.actions.saveAndActivate')}</span>
        </Button>
      </div>
    </div>
  );
}
