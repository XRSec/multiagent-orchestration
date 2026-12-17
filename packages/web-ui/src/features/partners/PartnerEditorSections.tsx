/**
 * Purpose: Modular form sections for PartnerEditorDrawer (Identity & Models, SOUL.md code editor, nativeTools grid, and Diagnostics).
 * Context: Keeps every partner configuration component well under 260 lines and every function strictly <= 50 lines.
 * Exports/Usage: Import PartnerIdentitySection, PartnerSoulCodeEditor, PartnerToolsSection, and PartnerAdvancedSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./partnerEditorModel.ts.
 */
import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Plus, X } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import type { ModelTier, PartnerDetailRecord } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  COMMON_NATIVE_TOOLS,
  READONLY_TOOL_PRESET,
  countSoulMetrics,
  slugifyPartnerId,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';

const MODEL_TIER_OPTIONS: readonly SegmentedOption<ModelTier>[] = [
  { value: 'inherit', label: 'inherit' },
  { value: 'pro', label: 'pro' },
  { value: 'flash', label: 'flash' },
  { value: 'flash_lite', label: 'flash_lite' },
];

function PartnerRoutingAndTagsFields({
  draft,
  readOnly,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('editorSections.modelTierLabel')}</label>
        <SegmentedControl size="xs" ariaLabel={t('model.tierLabel')} options={MODEL_TIER_OPTIONS} value={draft.modelTier} onChange={(next) => !readOnly && onPatch({ modelTier: next })} />
      </div>
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('editorSections.skillsLabel')}</label>
          <Input size="sm" value={draft.skillsText} disabled={readOnly} onChange={(e) => onPatch({ skillsText: e.target.value })} placeholder={t('editorSections.skillsPlaceholder')} aria-label={t('editorSections.skillsAria')} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('profile.tagsLabel')}</label>
          <Input size="sm" value={draft.tagsText} disabled={readOnly} onChange={(e) => onPatch({ tagsText: e.target.value })} placeholder={t('editorSections.tagsPlaceholder')} aria-label={t('profile.tagsAria')} />
        </div>
      </div>
    </>
  );
}

export function PartnerIdentitySection({
  draft,
  mode,
  readOnly,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  mode: 'create' | 'edit';
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const { t } = useTranslation('partners');
  const autoSlug = slugifyPartnerId(draft.name);
  return (
    <section className="mbot-pedit-section" aria-label={t('editorSections.identityAria')}>
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">{t('editorSections.identityTitle')}</span>
      </div>
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('profile.displayNameRequired')}</label>
          <Input size="sm" value={draft.name} disabled={readOnly} onChange={(e) => onPatch({ name: e.target.value })} placeholder={t('editorSections.namePlaceholder')} aria-label={t('profile.displayNameAria')} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{mode === 'create' ? t('editorSections.idCreateLabel') : t('editorSections.idEditLabel')}</label>
          <Input size="sm" value={draft.id} disabled={mode === 'edit' || readOnly} onChange={(e) => onPatch({ id: e.target.value })} placeholder={autoSlug ? t('editorSections.idAutoPlaceholder', { slug: autoSlug }) : t('editorSections.idExamplePlaceholder')} aria-label={t('profile.partnerIdLabel')} />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('profile.descriptionLabel')}</label>
        <Textarea rows={2} value={draft.description} disabled={readOnly} onChange={(e) => onPatch({ description: e.target.value })} placeholder={t('editorSections.descriptionPlaceholder')} aria-label={t('profile.descriptionAria')} style={{ minHeight: 58 }} />
      </div>
      <PartnerRoutingAndTagsFields draft={draft} readOnly={readOnly} onPatch={onPatch} />
    </section>
  );
}

function insertTwoSpaceTab(
  event: KeyboardEvent<HTMLTextAreaElement>,
  value: string,
  readOnly: boolean,
  onChange: (next: string) => void,
): void {
  if (event.key !== 'Tab' || readOnly) return;
  event.preventDefault();
  const target = event.currentTarget;
  const start = target.selectionStart ?? value.length;
  const end = target.selectionEnd ?? value.length;
  onChange(`${value.slice(0, start)}  ${value.slice(end)}`);
  window.requestAnimationFrame(() => {
    target.selectionStart = start + 2;
    target.selectionEnd = start + 2;
  });
}

export function PartnerSoulCodeEditor({
  value,
  readOnly,
  onChange,
}: {
  value: string;
  readOnly: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation('partners');
  const stats = countSoulMetrics(value);

  return (
    <section className="mbot-pedit-section" aria-label={t('editorSections.soulEditorAria')}>
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">{t('editorSections.soulEditorTitle')}</span>
        <span className="mbot-pedit-hint">{t('editorSections.soulEditorHint')}</span>
      </div>
      <div className="mbot-soul-editor">
        <div className="mbot-soul-editor__bar">
          <span>SOUL.md</span>
          <span className="mbot-soul-editor__stats">{t('personality.metricsBadge', { lines: stats.lines, chars: stats.chars })}</span>
        </div>
        <textarea
          className="mbot-soul-editor__textarea"
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          aria-label={t('editorSections.soulTextareaAria')}
          placeholder={t('editorSections.soulTextareaPlaceholder')}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => insertTwoSpaceTab(e, value, readOnly, onChange)}
        />
      </div>
    </section>
  );
}

function CustomToolAdder({
  extraTools,
  readOnly,
  onAdd,
  onRemove,
}: {
  extraTools: readonly string[];
  readOnly: boolean;
  onAdd: (tool: string) => void;
  onRemove: (tool: string) => void;
}) {
  const { t } = useTranslation('partners');
  const [input, setInput] = useState('');
  const submit = (): void => {
    const clean = input.trim();
    if (!clean) return;
    onAdd(clean);
    setInput('');
  };

  return (
    <>
      {!readOnly ? (
        <div className="mbot-custom-tools-bar">
          <Input size="sm" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} placeholder={t('editorSections.customToolPlaceholder')} aria-label={t('editorSections.customToolAria')} />
          <Button type="button" variant="secondary" size="sm" onClick={submit}><Plus size={13} /><span>{t('model.add')}</span></Button>
        </div>
      ) : null}
      {extraTools.length > 0 ? (
        <div className="mbot-custom-tools-chips">
          {extraTools.map((tool) => (
            <span key={tool} className="mbot-custom-tool-chip">
              <span>{tool}</span>
              {!readOnly ? <button type="button" className="mbot-custom-tool-chip__rm" aria-label={t('editorSections.removeToolAria', { tool })} onClick={() => onRemove(tool)}><X size={11} /></button> : null}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

function CommonToolsCheckboxGrid({
  selectedSet,
  readOnly,
  onToggle,
}: {
  selectedSet: ReadonlySet<string>;
  readOnly: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <div className="mbot-tools-grid">
      {COMMON_NATIVE_TOOLS.map((tool) => {
        const checked = selectedSet.has(tool.id);
        return (
          <button
            key={tool.id}
            type="button"
            role="checkbox"
            aria-checked={checked}
            disabled={readOnly}
            className={`mbot-tool-toggle${checked ? ' mbot-tool-toggle--checked' : ''}`}
            onClick={() => onToggle(tool.id)}
          >
            <div className="mbot-tool-toggle__info">
              <span className="mbot-tool-toggle__name">{tool.id}</span>
              <span className="mbot-tool-toggle__hint">{tool.hint}</span>
            </div>
            {checked ? <Check size={14} style={{ color: 'var(--focus-ring)', flexShrink: 0 }} /> : null}
          </button>
        );
      })}
    </div>
  );
}

export function PartnerToolsSection({
  nativeTools,
  readOnly,
  onChange,
}: {
  nativeTools: readonly string[];
  readOnly: boolean;
  onChange: (nextTools: string[]) => void;
}) {
  const { t } = useTranslation('partners');
  const selectedSet = new Set(nativeTools);
  const presetIds = new Set(COMMON_NATIVE_TOOLS.map((tool) => tool.id));
  const extraTools = nativeTools.filter((tool) => !presetIds.has(tool));
  const toggleTool = (id: string): void => {
    if (!readOnly) onChange(selectedSet.has(id) ? nativeTools.filter((item) => item !== id) : [...nativeTools, id]);
  };

  return (
    <section className="mbot-pedit-section" aria-label={t('editorSections.toolsAria')}>
      <div className="mbot-pedit-section__head">
        <div className="mbot-pedit-section__title-wrap">
          <span className="mbot-pedit-section__title">{t('capabilities.nativeToolsTitle')}</span>
          <Badge tone="neutral" size="xs" mono>{nativeTools.length}</Badge>
        </div>
        {!readOnly ? (
          <div className="mbot-pedit-section__btns">
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([...READONLY_TOOL_PRESET])}>{t('capabilities.presetReadonly')}</Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([...COMMON_NATIVE_TOOLS.map((tool) => tool.id), ...extraTools])}>{t('capabilities.presetCommon')}</Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([])}>{t('capabilities.presetClear')}</Button>
          </div>
        ) : null}
      </div>
      <CommonToolsCheckboxGrid selectedSet={selectedSet} readOnly={readOnly} onToggle={toggleTool} />
      <CustomToolAdder extraTools={extraTools} readOnly={readOnly} onAdd={(tool) => !selectedSet.has(tool) && onChange([...nativeTools, tool])} onRemove={(tool) => onChange(nativeTools.filter((item) => item !== tool))} />
    </section>
  );
}

export function PartnerAdvancedSection({ detail }: { detail: PartnerDetailRecord | null }) {
  const { t } = useTranslation('partners');
  const [copied, setCopied] = useState(false);
  if (!detail) return null;

  const copyEpoch = async (): Promise<void> => {
    if (!detail.runtimeEpochSha256) return;
    const ok = await copyTextToClipboard(detail.runtimeEpochSha256);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <details className="mbot-pedit-advanced">
      <summary className="mbot-pedit-advanced__summary">
        {t('editorSections.diagnosticsSummary', { count: detail.mountedSkills.length })}
      </summary>
      <div className="mbot-pedit-advanced__body">
        <div className="mbot-pedit-kv">
          <span className="mbot-pedit-label">{t('editorSections.sourceOriginLabel')}</span>
          <Badge tone="outline" size="xs" mono>{`${detail.sourceOrigin}${detail.sourceDir ? ` · ${detail.sourceDir}` : ''}`}</Badge>
        </div>
        <div className="mbot-pedit-kv">
          <span className="mbot-pedit-label">Epoch SHA-256</span>
          <div className="mbot-pedit-section__btns">
            <code className="mbot-pedit-kv__code">{detail.runtimeEpochSha256 || '—'}</code>
            <Button type="button" variant="ghost" size="xs" iconOnly aria-label={t('advanced.copyEpochAria')} onClick={() => void copyEpoch()}>
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </Button>
          </div>
        </div>
        {detail.mountedSkills.length > 0 ? (
          <div className="mbot-custom-tools-chips">
            {detail.mountedSkills.map((s) => <Badge key={s.name} tone="info" size="xs" mono>{`${s.name} (${s.relativePath})`}</Badge>)}
          </div>
        ) : null}
      </div>
    </details>
  );
}
