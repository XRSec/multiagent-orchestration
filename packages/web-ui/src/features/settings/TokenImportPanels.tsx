/**
 * Purpose: Interactive Antigravity OAuth token importer & Cindy-style Claude Code provider list -> drill-down manager.
 * Context: Uses tokenAutocomplete.ts and claudeProviderModel.ts with daemonStore Phase 6 endpoints.
 * Exports/Usage: Export AntigravityTokenImportPanel and ClaudeProviderImportPanel.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./ClaudeProviderEditor.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  KeyRound,
  Plus,
  RotateCcw,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ClaudeProviderProfile } from '../../types/index.ts';
import { ClaudeProviderEditor } from './ClaudeProviderEditor.tsx';
import {
  countEnabledClaudeModels,
  getClaudeProviderPreset,
  maskProviderCredential,
} from './claudeProviderModel.ts';
import { parseAntigravityImportToken, type AntigravityTokenParseResult } from './tokenAutocomplete.ts';
import './claudeProvider.css';

type ProviderPanelView =
  | { readonly mode: 'list' }
  | { readonly mode: 'create' }
  | { readonly mode: 'edit'; readonly providerId: string };

function AgyTokenPreviewBox({ preview }: { preview: AntigravityTokenParseResult | null }) {
  const { t } = useTranslation('providers');
  if (!preview) return null;
  if (!preview.valid) return <div className="mbot-eng-preview mbot-eng-preview--err">{preview.error}</div>;
  return (
    <div className="mbot-eng-preview mbot-eng-preview--ok">
      <div className="mbot-eng-preview__row">
        <Badge tone="ok" size="xs"><Sparkles size={10} /><span>{preview.statusLabel}</span></Badge>
        <code className="mbot-eng-preview__mono">refresh_token: {preview.maskedRefreshToken}</code>
      </div>
      <details className="mbot-eng-preview__details">
        <summary>{t('tokens.importPanel.previewSummary')}</summary>
        <pre>{preview.normalizedJson}</pre>
      </details>
    </div>
  );
}

export function AntigravityTokenImportPanel() {
  const { t } = useTranslation('providers');
  const [rawInput, setRawInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const preview = useMemo(() => (rawInput.trim() ? parseAntigravityImportToken(rawInput) : null), [rawInput]);

  const runAction = async (work: () => Promise<string>, fallbackErr: string): Promise<void> => {
    setBusy(true);
    setFeedback(null);
    try {
      setFeedback({ tone: 'ok', text: await work() });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : fallbackErr });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mbot-eng-import-box">
      <div className="mbot-eng-import-box__head">
        <span className="mbot-eng-import-box__title"><KeyRound size={13} /><span>{t('tokens.importPanel.agyTitle')}</span></span>
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => void runAction(async () => { await daemonStore.resetAntigravityOAuth(); return t('tokens.importPanel.resetSuccess'); }, t('tokens.importPanel.resetFailed'))}>
          <RotateCcw size={12} /><span>{t('tokens.importPanel.clearCredsBtn')}</span>
        </Button>
      </div>
      <Textarea rows={3} value={rawInput} onChange={(e) => { setRawInput(e.target.value); setFeedback(null); }} placeholder={t('tokens.importPanel.agyPlaceholder')} aria-label={t('tokens.importPanel.agyInputAria')} style={{ minHeight: 72, fontFamily: 'var(--font-mono)', fontSize: 12 }} />
      <AgyTokenPreviewBox preview={preview} />
      {feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${feedback.tone}`}>{feedback.text}</div> : null}
      <div className="mbot-eng-import-box__actions">
        <Button type="button" variant="cta" size="sm" loading={busy} disabled={!preview || !preview.valid} onClick={() => void runAction(async () => { const res = await daemonStore.importAntigravityOAuthToken(rawInput); setRawInput(''); return t('tokens.importPanel.activatedToken', { email: res.status.email ?? t('tokens.importPanel.verifiedFallback'), suffix: res.wasAutoCompleted ? t('tokens.importPanel.autoCompletedSuffix') : '' }); }, t('tokens.importPanel.importTokenFailed'))}>
          <Upload size={13} /><span>{t('tokens.importPanel.importAndActivate')}</span>
        </Button>
      </div>
    </div>
  );
}

function ProviderListHeader({
  hasOverride,
  busy,
  onAdd,
  onResetDefault,
}: {
  readonly hasOverride: boolean;
  readonly busy: boolean;
  readonly onAdd: () => void;
  readonly onResetDefault: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-panel__head">
      <div className="mbot-cp-panel__title-block">
        <span className="mbot-eng-import-box__title">{t('tokens.importPanel.claudeTitle')}</span>
        <span className="mbot-cp-panel__subtitle">{t('tokens.importPanel.claudeSubtitle')}</span>
      </div>
      <div className="mbot-cp-panel__head-actions">
        {hasOverride ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onResetDefault}>
            <RotateCcw size={12} /><span>{t('common.actions.resetDefault')}</span>
          </Button>
        ) : null}
        <Button type="button" variant="cta" size="sm" disabled={busy} onClick={onAdd}>
          <Plus size={13} /><span>{t('tokens.importPanel.addProvider')}</span>
        </Button>
      </div>
    </div>
  );
}

function ProviderListRow({
  profile,
  active,
  busy,
  onActivate,
  onEdit,
}: {
  readonly profile: ClaudeProviderProfile;
  readonly active: boolean;
  readonly busy: boolean;
  readonly onActivate: () => void;
  readonly onEdit: () => void;
}) {
  const { t } = useTranslation('providers');
  const tagLabel = profile.providerKind === 'custom' ? t('claude.presets.customShort') : getClaudeProviderPreset(profile.providerKind).shortLabel;
  const maskedKey = maskProviderCredential(profile);
  const counts = countEnabledClaudeModels(profile.models);
  const metaSummary = `${profile.baseUrl || t('tokens.importPanel.defaultEndpoint')} · ${t('common.models.totalCount', { count: counts.total })}`;

  return (
    <div className={`mbot-cp-row${active ? ' mbot-cp-row--active' : ''}`}>
      <button type="button" className="mbot-cp-row__main" disabled={busy} onClick={onEdit}>
        <div className="mbot-cp-row__title-row">
          <Badge tone="neutral" size="xs">{tagLabel}</Badge>
          <span className="mbot-cp-row__name">{profile.name}</span>
          {active ? <Badge tone="ok" size="xs"><CheckCircle2 size={10} /><span>{t('common.status.active')}</span></Badge> : null}
        </div>
        <div className="mbot-cp-row__meta">
          <span>{metaSummary}</span>
          {maskedKey ? <code className="mbot-eng-preview__mono">{maskedKey}</code> : null}
        </div>
      </button>
      <div className="mbot-cp-row__trailing">
        {!active ? (
          <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onActivate}>{t('common.actions.enable')}</Button>
        ) : null}
        <button type="button" className="mbot-cp-row__chevron-btn" disabled={busy} aria-label={t('tokens.importPanel.editAria', { name: profile.name })} onClick={onEdit}>
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}

function ProviderListBody({
  providers,
  activeProviderId,
  busy,
  onActivate,
  onEdit,
}: {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
  readonly busy: boolean;
  readonly onActivate: (profile: ClaudeProviderProfile) => void;
  readonly onEdit: (id: string) => void;
}) {
  const { t } = useTranslation('providers');
  if (providers.length === 0) {
    return <div className="mbot-cp-cards-empty">{t('tokens.importPanel.emptyProviders')}</div>;
  }
  return (
    <div className="mbot-cp-list" role="list" aria-label={t('tokens.importPanel.listAria')}>
      {providers.map((p) => (
        <ProviderListRow
          key={p.id}
          profile={p}
          active={p.id === activeProviderId}
          busy={busy}
          onActivate={() => onActivate(p)}
          onEdit={() => onEdit(p.id)}
        />
      ))}
    </div>
  );
}

function ProviderEditorPanel({
  mode,
  profile,
  activeProviderId,
  onDone,
}: {
  readonly mode: 'create' | 'edit';
  readonly profile: ClaudeProviderProfile | null;
  readonly activeProviderId: string | null;
  readonly onDone: (feedback?: { readonly tone: 'ok' | 'danger'; readonly text: string }) => void;
}) {
  return (
    <div className="mbot-eng-import-box mbot-cp-panel">
      <ClaudeProviderEditor
        mode={mode}
        editingProfile={profile}
        isActiveProfile={Boolean(profile && profile.id === activeProviderId)}
        onBack={() => onDone()}
        onCancel={() => onDone()}
        onSaved={(saved, activated) => onDone({ tone: 'ok', text: i18n.t(activated ? 'providers:tokens.importPanel.savedAndActivated' : 'providers:tokens.importPanel.savedProvider', { name: saved.name }) })}
        onDeleted={(deleted) => onDone({ tone: 'ok', text: i18n.t('providers:tokens.importPanel.deletedProvider', { name: deleted.name }) })}
      />
    </div>
  );
}

async function runPanelMutation(
  work: () => Promise<string>,
  fallbackErr: string,
  setBusy: (b: boolean) => void,
  setFeedback: (fb: { readonly tone: 'ok' | 'danger'; readonly text: string } | null) => void,
): Promise<void> {
  setBusy(true);
  setFeedback(null);
  try { setFeedback({ tone: 'ok', text: await work() }); }
  catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : fallbackErr }); }
  finally { setBusy(false); }
}

export function ClaudeProviderImportPanel() {
  const providers = useDaemonStore((s) => s.claudeProviders);
  const activeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const claudeAuthSource = useDaemonStore((s) => s.enginesStatus.claude.authSource);
  const [view, setView] = useState<ProviderPanelView>({ mode: 'list' });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly tone: 'ok' | 'danger'; readonly text: string } | null>(null);

  useEffect(() => {
    void daemonStore.fetchClaudeLocalProviders().catch(() => null);
    void daemonStore.loadClaudeProviders().catch(() => null);
  }, []);

  const editingProfile = useMemo(
    () => (view.mode === 'edit' ? providers.find((p) => p.id === view.providerId) ?? null : null),
    [view, providers],
  );
  if (view.mode === 'create' || (view.mode === 'edit' && editingProfile)) {
    return (
      <ProviderEditorPanel
        mode={view.mode}
        profile={view.mode === 'edit' ? editingProfile : null}
        activeProviderId={activeProviderId}
        onDone={(nextFeedback) => { setView({ mode: 'list' }); if (nextFeedback) setFeedback(nextFeedback); }}
      />
    );
  }
  const onReset = () => void runPanelMutation(async () => { await daemonStore.applyClaudeProviderConfig({ clear: true }); await daemonStore.loadClaudeProviders().catch(() => null); return i18n.t('providers:tokens.importPanel.resetClaudeOk'); }, i18n.t('providers:tokens.importPanel.resetClaudeFailed'), setBusy, setFeedback);
  const onActivate = (p: ClaudeProviderProfile) => void runPanelMutation(async () => { await daemonStore.activateClaudeProvider(p.id); return i18n.t('providers:tokens.importPanel.activatedProvider', { name: p.name }); }, i18n.t('providers:tokens.importPanel.activateProviderFailed'), setBusy, setFeedback);

  return (
    <div className="mbot-eng-import-box mbot-cp-panel">
      <ProviderListHeader hasOverride={Boolean(activeProviderId) || claudeAuthSource === 'env-override'} busy={busy} onAdd={() => { setFeedback(null); setView({ mode: 'create' }); }} onResetDefault={onReset} />
      {feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${feedback.tone}`}>{feedback.text}</div> : null}
      <ProviderListBody providers={providers} activeProviderId={activeProviderId} busy={busy} onActivate={onActivate} onEdit={(id) => { setFeedback(null); setView({ mode: 'edit', providerId: id }); }} />
    </div>
  );
}
