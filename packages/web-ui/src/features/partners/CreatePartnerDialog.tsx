/**
 * Purpose: Clean modal Dialog for creating a new Partner or cloning a read-only built-in Partner.
 * Context: Invoked from PartnerRosterRail "+ 新建伙伴" or PartnerAdvancedSubpage "以此为模板新建伙伴".
 * Exports/Usage: Export CreatePartnerDialog and CreatePartnerDialogProps from './CreatePartnerDialog.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { Button, Dialog, Input, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PartnerDetailRecord } from '../../types/index.ts';
import { AvatarPickerDialog, EntityAvatar } from '../avatar/index.ts';
import { UnifiedModelSelector } from '../model-selector/index.ts';
import {
  clonePartnerDraft,
  createBlankPartnerDraft,
  draftToUpsertPartnerInput,
  slugifyPartnerId,
  validatePartnerDraft,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';
import './partnerEditor.css';

export interface CreatePartnerDialogProps {
  readonly open: boolean;
  readonly cloneSource: PartnerDetailRecord | null;
  readonly onClose: () => void;
  readonly onCreated: (partnerId: string) => void;
}

function CreatePartnerAvatarRow({ avatarId, avatarName, draft, onOpen }: {
  readonly avatarId: string;
  readonly avatarName: string;
  readonly draft: PartnerEditorDraft;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-avatar-field-row">
      <div className="mbot-avatar-field-row__identity">
        <EntityAvatar id={avatarId} name={avatarName} avatar={draft.avatar} avatarColor={draft.avatarColor} size="lg" onClick={onOpen} />
        <div className="mbot-avatar-field-row__meta">
          <span className="mbot-avatar-field-row__title">{t('profile.avatarTitle')}</span>
          <span className="mbot-avatar-field-row__hint">{t('createDialog.avatarHint')}</span>
        </div>
      </div>
      <div className="mbot-avatar-field-row__actions">
        <Button type="button" variant="secondary" size="xs" data-testid="create-partner-avatar-btn" onClick={onOpen}>{t('profile.changeAvatar')}</Button>
      </div>
    </div>
  );
}

function CreatePartnerFormBody({ draft, error, onPatch, onOpenAvatarPicker, onSubmit }: {
  readonly draft: PartnerEditorDraft; readonly error: string | null;
  readonly onPatch: (next: Partial<PartnerEditorDraft>) => void;
  readonly onOpenAvatarPicker: () => void; readonly onSubmit: (e: FormEvent) => void;
}) {
  const { t } = useTranslation('partners');
  const autoSlug = slugifyPartnerId(draft.name);
  return (
    <form id="mbot-create-partner-form" className="mbot-pedit-form" onSubmit={onSubmit}>
      {error ? <div className="mbot-pedit-error" role="alert">{error}</div> : null}
      <CreatePartnerAvatarRow avatarId={draft.id.trim() || autoSlug || 'new-partner'} avatarName={draft.name.trim() || t('createDialog.defaultEntityName')} draft={draft} onOpen={onOpenAvatarPicker} />
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('createDialog.displayNameRequired')}</label>
          <Input size="sm" value={draft.name} placeholder={t('createDialog.namePlaceholder')} aria-label={t('createDialog.nameAria')} onChange={(e) => onPatch({ name: e.target.value })} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{t('editorSections.idCreateLabel')}</label>
          <Input size="sm" value={draft.id} placeholder={autoSlug ? t('editorSections.idAutoPlaceholder', { slug: autoSlug }) : t('createDialog.idExamplePlaceholder')} aria-label={t('createDialog.idAria')} onChange={(e) => onPatch({ id: e.target.value })} />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('profile.descriptionLabel')}</label>
        <Input size="sm" value={draft.description} placeholder={t('createDialog.descriptionPlaceholder')} aria-label={t('createDialog.descriptionAria')} onChange={(e) => onPatch({ description: e.target.value })} />
      </div>
      <div className="mbot-pedit-field">
        <div className="mbot-pedit-section__head">
          <label className="mbot-pedit-label">{t('createDialog.initialModelLabel')}</label>
          <UnifiedModelSelector
            engine={draft.defaultHarness}
            engineFilter="all"
            modelId={draft.defaultModel.trim() || null}
            effortLevel={draft.defaultEffort}
            ultracode={draft.ultracode}
            fastMode={Boolean(draft.fastMode)}
            inheritTriggerLabel={t('card.followSessionModel')}
            inheritOptionLabel={t('createDialog.inheritOptionLabel')}
            placement="bottom"
            onChange={(next) => onPatch({ defaultHarness: next.engine, explicitHarness: true, defaultModel: next.modelId ?? '', defaultEffort: next.effortLevel, ultracode: next.ultracode, ...(next.fastMode !== undefined ? { fastMode: next.fastMode } : next.engine !== 'claude-code' ? { fastMode: false } : {}) })}
          />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('createDialog.initialSoulLabel')}</label>
        <Textarea rows={4} value={draft.soulMarkdown} aria-label={t('createDialog.soulAria')} onChange={(e) => onPatch({ soulMarkdown: e.target.value })} />
      </div>
    </form>
  );
}

export function CreatePartnerDialog({ open, cloneSource, onClose, onCreated }: CreatePartnerDialogProps) {
  const { t } = useTranslation(['partners', 'common']);
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const defaultPerm = useDaemonStore((s) => s.settings.defaultPartnerPermissionMode);
  const [draft, setDraft] = useState<PartnerEditorDraft>(() => createBlankPartnerDraft(defaultHarness, defaultPerm));
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setDraft(cloneSource ? clonePartnerDraft(cloneSource) : createBlankPartnerDraft(defaultHarness, defaultPerm));
  }, [open, cloneSource, defaultHarness, defaultPerm]);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const validationErr = validatePartnerDraft(draft, 'create');
    if (validationErr) { setError(validationErr); return; }
    setSaving(true); setError(null);
    try {
      const created = await daemonStore.savePartner('create', draftToUpsertPartnerInput(draft, 'create'));
      onCreated(created.manifest.id); onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('createDialog.createFailed'));
    } finally { setSaving(false); }
  };

  const footer = (
    <>
      <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
      <Button type="submit" form="mbot-create-partner-form" variant="cta" size="sm" loading={saving}><Plus size={14} /><span>{t('roster.createPartner')}</span></Button>
    </>
  );

  return (
    <Dialog open={open} onClose={() => !saving && onClose()} maxWidth="md" title={cloneSource ? t('createDialog.cloneTitle', { name: cloneSource.manifest.name }) : t('roster.createPartner')} description={t('createDialog.dialogDescription')} footer={footer}>
      <CreatePartnerFormBody draft={draft} error={error} onPatch={(n) => { setError(null); setDraft((p) => ({ ...p, ...n })); }} onOpenAvatarPicker={() => setAvatarPickerOpen(true)} onSubmit={(e) => void handleSubmit(e)} />
      <AvatarPickerDialog open={avatarPickerOpen} mode="partner" entityId={draft.id.trim() || slugifyPartnerId(draft.name) || 'new-partner'} entityName={draft.name.trim() || t('createDialog.defaultEntityName')} currentAvatar={draft.avatar} currentAvatarColor={draft.avatarColor} onClose={() => setAvatarPickerOpen(false)} onApply={(next) => setDraft((p) => ({ ...p, avatar: next.avatar, avatarColor: next.avatarColor }))} />
    </Dialog>
  );
}
