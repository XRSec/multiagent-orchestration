/**
 * Purpose: Profile ('资料') and Personality ('性格与说话习惯' SOUL.md editor + Markdown preview) sub-pages for Cindy Partner Settings.
 * Context: Rendered inside PartnerSettingsPanel when activePage is 'profile' or 'personality'.
 * Exports/Usage: Export PartnerProfileSubpage and PartnerPersonalitySubpage from './PartnerProfileSubpages.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../model-selector/index.ts, ./partnerEditorModel.ts, ./partnerSoulMarkdown.ts.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Switch,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import type { PermissionMode } from '../../types/index.ts';
import { AvatarPickerDialog, EntityAvatar } from '../avatar/index.ts';
import { PERMISSION_MODE_META } from '../model-selector/index.ts';
import { countSoulMetrics, isDefaultPartnerId, type PartnerEditorDraft } from './partnerEditorModel.ts';
import { parseSoulMarkdown, tokenizeSoulInline, type SoulBlock } from './partnerSoulMarkdown.ts';

function renderSoulInline(text: string): ReactNode {
  return tokenizeSoulInline(text).map((tok, i) => {
    if (tok.kind === 'code') return <code key={i} className="mbot-soul-doc__inline-code">{tok.value}</code>;
    if (tok.kind === 'strong') return <strong key={i}>{tok.value}</strong>;
    return <span key={i}>{tok.value}</span>;
  });
}

function renderSoulBlock(block: SoulBlock, idx: number): ReactNode {
  switch (block.kind) {
    case 'heading':
      return <div key={idx} className={`mbot-soul-doc__h${block.level}`}>{renderSoulInline(block.text)}</div>;
    case 'paragraph':
      return <p key={idx} className="mbot-soul-doc__p">{renderSoulInline(block.text)}</p>;
    case 'ul':
      return <ul key={idx} className="mbot-soul-doc__list">{block.items.map((it, j) => <li key={j}>{renderSoulInline(it)}</li>)}</ul>;
    case 'ol':
      return <ol key={idx} className="mbot-soul-doc__list mbot-soul-doc__list--ordered">{block.items.map((it, j) => <li key={j}>{renderSoulInline(it)}</li>)}</ol>;
    case 'quote':
      return <blockquote key={idx} className="mbot-soul-doc__quote">{block.lines.map((l, j) => <div key={j}>{renderSoulInline(l)}</div>)}</blockquote>;
    case 'code':
      return <pre key={idx} className="mbot-soul-doc__code"><code>{block.code}</code></pre>;
    case 'hr':
      return <hr key={idx} className="mbot-soul-doc__hr" />;
  }
}

function ProfileBanner({ readOnly, isDefault, onClone }: { readonly readOnly: boolean; readonly isDefault: boolean; readonly onClone: () => void }) {
  const { t } = useTranslation('partners');
  if (readOnly) {
    return (
      <div className="mbot-pedit-readonly-banner">
        <span>{t('profile.readonlyBanner')}</span>
        <Button type="button" variant="secondary" size="xs" onClick={onClone}>{t('profile.cloneCreate')}</Button>
      </div>
    );
  }
  if (!isDefault) return null;
  return (
    <div className="mbot-pedit-readonly-banner" role="note">
      <span>{t('profile.defaultBanner')}</span>
    </div>
  );
}

function PartnerAvatarFieldRow({
  avatarId, avatarName, avatar, avatarColor, readOnly, onOpenPicker,
}: {
  readonly avatarId: string;
  readonly avatarName: string;
  readonly avatar?: string | null;
  readonly avatarColor?: string | null;
  readonly readOnly: boolean;
  readonly onOpenPicker: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-avatar-field-row">
      <div className="mbot-avatar-field-row__identity">
        <EntityAvatar id={avatarId} name={avatarName} avatar={avatar} avatarColor={avatarColor} size="lg" onClick={readOnly ? undefined : onOpenPicker} />
        <div className="mbot-avatar-field-row__meta">
          <span className="mbot-avatar-field-row__title">{t('profile.avatarTitle')}</span>
          <span className="mbot-avatar-field-row__hint">{t('profile.avatarHint')}</span>
        </div>
      </div>
      {!readOnly ? (
        <div className="mbot-avatar-field-row__actions">
          <Button type="button" variant="secondary" size="xs" data-testid="partner-change-avatar-btn" onClick={onOpenPicker}>{t('profile.changeAvatar')}</Button>
        </div>
      ) : null}
    </div>
  );
}

function ProfileBasicCard({ draft, displayId, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly displayId: string;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const { t } = useTranslation('partners');
  const [pickerOpen, setPickerOpen] = useState(false);
  const avatarId = draft.id || 'partner-preview';
  const avatarName = draft.name || displayId || 'P';
  return (
    <div className="mbot-pedit-section">
      <PartnerAvatarFieldRow avatarId={avatarId} avatarName={avatarName} avatar={draft.avatar} avatarColor={draft.avatarColor} readOnly={readOnly} onOpenPicker={() => setPickerOpen(true)} />
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('profile.displayNameRequired')}</label>
          <Input size="sm" value={draft.name} disabled={readOnly} aria-label={t('profile.displayNameAria')} onChange={(e) => onPatch({ name: e.target.value })} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('profile.partnerIdLabel')}</label>
          <Input size="sm" value={displayId} disabled aria-label={t('profile.partnerIdLabel')} />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('profile.descriptionLabel')}</label>
        <Textarea rows={3} value={draft.description} disabled={readOnly} placeholder={t('profile.descriptionPlaceholder')} aria-label={t('profile.descriptionAria')} onChange={(e) => onPatch({ description: e.target.value })} />
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('profile.tagsLabel')}</label>
        <Input size="sm" value={draft.tagsText} disabled={readOnly} placeholder={t('profile.tagsPlaceholder')} aria-label={t('profile.tagsAria')} onChange={(e) => onPatch({ tagsText: e.target.value })} />
      </div>
      <AvatarPickerDialog
        open={pickerOpen} mode="partner" entityId={avatarId} entityName={avatarName}
        currentAvatar={draft.avatar} currentAvatarColor={draft.avatarColor}
        onClose={() => setPickerOpen(false)} onApply={(next) => onPatch({ avatar: next.avatar, avatarColor: next.avatarColor })}
      />
    </div>
  );
}

function ProfileRoleCard({ draft, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const { t } = useTranslation('partners');
  const permOptions: readonly SegmentedOption<PermissionMode>[] = [
    { value: 'default', label: PERMISSION_MODE_META.default.label },
    { value: 'accept-edits', label: PERMISSION_MODE_META['accept-edits'].label },
    { value: 'auto', label: PERMISSION_MODE_META.auto.label },
    { value: 'bypass', label: PERMISSION_MODE_META.bypass.label },
  ];
  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('profile.defaultPermissionLabel')}</label>
        <SegmentedControl size="xs" ariaLabel={t('profile.defaultPermissionAria')} options={permOptions} value={draft.defaultPermissionMode} onChange={(mode) => !readOnly && onPatch({ defaultPermissionMode: mode })} />
        <span className="mbot-pedit-hint">{PERMISSION_MODE_META[draft.defaultPermissionMode].hint}</span>
      </div>
      <div className="mbot-pedit-role-switches">
        <label className="mbot-pedit-switch-item">
          <Switch checked={draft.mainAgent} disabled={readOnly} ariaLabel={t('profile.mainAgentAria')} onCheckedChange={(v) => onPatch({ mainAgent: v })} />
          <span>{t('profile.mainAgentLabel')}</span>
        </label>
        <label className="mbot-pedit-switch-item">
          <Switch checked={draft.subagent} disabled={readOnly} ariaLabel={t('profile.subagentAria')} onCheckedChange={(v) => onPatch({ subagent: v })} />
          <span>{t('profile.subagentLabel')}</span>
        </label>
      </div>
    </div>
  );
}

export function PartnerProfileSubpage({ draft, readOnly, onPatch, onClone }: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
  readonly onClone: () => void;
}) {
  const isDefault = isDefaultPartnerId(draft.id);
  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-profile">
      <ProfileBanner readOnly={readOnly} isDefault={isDefault} onClone={onClone} />
      <ProfileBasicCard draft={draft} displayId={isDefault ? 'default' : draft.id} readOnly={readOnly} onPatch={onPatch} />
      <ProfileRoleCard draft={draft} readOnly={readOnly} onPatch={onPatch} />
    </div>
  );
}

export function PartnerPersonalitySubpage({ soulMarkdown, readOnly, onChange }: {
  readonly soulMarkdown: string;
  readonly readOnly: boolean;
  readonly onChange: (next: string) => void;
}) {
  const { t } = useTranslation(['partners', 'common']);
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>(readOnly ? 'preview' : 'edit');
  const stats = countSoulMetrics(soulMarkdown);
  const blocks = parseSoulMarkdown(soulMarkdown);

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-personality">
      <div className="mbot-pedit-section">
        <div className="mbot-pedit-section__head">
          <div className="mbot-pedit-section__title-wrap">
            <span className="mbot-pedit-section__title">{t('personality.title')}</span>
            <Badge tone="outline" size="xs" mono>{t('personality.metricsBadge', { lines: stats.lines, chars: stats.chars })}</Badge>
          </div>
          <SegmentedControl size="xs" ariaLabel={t('personality.viewModeAria')} options={[{ value: 'edit', label: t('common:edit') }, { value: 'preview', label: t('personality.preview') }]} value={viewMode} onChange={setViewMode} />
        </div>
        {viewMode === 'edit' ? (
          <div className="mbot-soul-editor">
            <div className="mbot-soul-editor__bar"><span>SOUL.md</span><span className="mbot-soul-editor__stats">{readOnly ? t('personality.readOnly') : t('personality.independentSave')}</span></div>
            <textarea className="mbot-soul-editor__textarea" style={{ minHeight: 320 }} value={soulMarkdown} readOnly={readOnly} spellCheck={false} aria-label={t('personality.editorAria')} placeholder={t('personality.editorPlaceholder')} onChange={(e) => onChange(e.target.value)} />
          </div>
        ) : (
          <div className="mbot-cindy-soul-preview">
            {blocks.length === 0 ? <div className="mbot-pedit-hint">{t('personality.emptyPreview')}</div> : blocks.map((block, idx) => renderSoulBlock(block, idx))}
          </div>
        )}
      </div>
    </div>
  );
}
