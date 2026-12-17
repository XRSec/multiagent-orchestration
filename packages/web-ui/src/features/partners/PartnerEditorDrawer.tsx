/**
 * Purpose: Slide-over Partner CRUD configuration drawer supporting Create, Edit, Read-only Inspection, and Template Cloning.
 * Context: Loads PartnerDetailRecord from daemonStore.fetchPartnerDetail and persists via daemonStore.savePartner / removePartner.
 * Exports/Usage: Export PartnerEditorDrawer and PartnerEditorDrawerProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./PartnerEditorSections.tsx.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CopyPlus, Save, Trash2 } from 'lucide-react';
import { Badge, Button, Drawer } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { HarnessId, PartnerDetailRecord, PermissionMode } from '../../types/index.ts';
import {
  clonePartnerDraft,
  createBlankPartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  isCustomDeletablePartner,
  isDefaultPartnerId,
  validatePartnerDraft,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';
import {
  PartnerAdvancedSection,
  PartnerIdentitySection,
  PartnerSoulCodeEditor,
  PartnerToolsSection,
} from './PartnerEditorSections.tsx';
import { PartnerMcpEditor } from './PartnerMcpEditor.tsx';
import { PartnerGrantsSection } from './PartnerGrantsSection.tsx';
import { PartnerRuntimeSection } from './PartnerRuntimeSection.tsx';
import './partnerEditor.css';

export interface PartnerEditorDrawerProps {
  open: boolean;
  mode: 'create' | 'edit';
  targetPartnerId: string | null;
  onClose: () => void;
  onSaved?: (message: string) => void;
}

function usePartnerDetailLoader(
  props: PartnerEditorDrawerProps,
  defaultHarness: HarnessId,
  defaultPermissionMode: PermissionMode,
  setActiveMode: (m: 'create' | 'edit') => void,
  setDetail: (d: PartnerDetailRecord | null) => void,
  setDraft: (d: PartnerEditorDraft) => void,
  setError: (e: string | null) => void,
) {
  const [loadingDetail, setLoadingDetail] = useState(false);

  useEffect(() => {
    if (!props.open) return;
    setActiveMode(props.mode);
    setError(null);
    if (props.mode === 'create' || !props.targetPartnerId) {
      setDetail(null);
      setDraft(createBlankPartnerDraft(defaultHarness, defaultPermissionMode));
      return;
    }
    let alive = true;
    setLoadingDetail(true);
    void daemonStore
      .fetchPartnerDetail(props.targetPartnerId)
      .then((loaded) => { if (alive) { setDetail(loaded); if (loaded) setDraft(detailToPartnerDraft(loaded)); } })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : i18n.t('partners:editor.loadDetailFailed')); })
      .finally(() => { if (alive) setLoadingDetail(false); });
    return () => { alive = false; };
  }, [props.open, props.mode, props.targetPartnerId, defaultHarness, defaultPermissionMode, setActiveMode, setDetail, setDraft, setError]);

  return loadingDetail;
}

function usePartnerEditorController(props: PartnerEditorDrawerProps) {
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const defaultPartnerPermissionMode = useDaemonStore((s) => s.settings.defaultPartnerPermissionMode);
  const [activeMode, setActiveMode] = useState<'create' | 'edit'>(props.mode);
  const [detail, setDetail] = useState<PartnerDetailRecord | null>(null);
  const [draft, setDraft] = useState<PartnerEditorDraft>(() =>
    createBlankPartnerDraft(defaultHarness, defaultPartnerPermissionMode),
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingDetail = usePartnerDetailLoader(
    props,
    defaultHarness,
    defaultPartnerPermissionMode,
    setActiveMode,
    setDetail,
    setDraft,
    setError,
  );

  const patchDraft = (patch: Partial<PartnerEditorDraft>): void => {
    setError(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const switchToCloneCreate = (): void => {
    if (!detail) return;
    setActiveMode('create');
    setDraft(clonePartnerDraft(detail));
    setDetail(null);
    setError(null);
  };

  return {
    activeMode, detail, draft, loadingDetail, saving, setSaving, deleting, setDeleting,
    error, setError, patchDraft, switchToCloneCreate,
  };
}

function usePartnerEditorSubmissions(
  props: PartnerEditorDrawerProps,
  ctl: ReturnType<typeof usePartnerEditorController>,
  isReadOnly: boolean,
) {
  const { t } = useTranslation('partners');
  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (isReadOnly) return;
    const validationErr = validatePartnerDraft(ctl.draft, ctl.activeMode);
    if (validationErr) { ctl.setError(validationErr); return; }
    ctl.setSaving(true);
    ctl.setError(null);
    try {
      const payload = draftToUpsertPartnerInput(ctl.draft, ctl.activeMode);
      const saved = await daemonStore.savePartner(ctl.activeMode, payload, props.targetPartnerId ?? undefined);
      props.onSaved?.(
        ctl.activeMode === 'create'
          ? t('editor.savedCreatedMessage', { name: saved.manifest.name, id: saved.id })
          : t('editor.savedUpdatedMessage', { name: saved.manifest.name }),
      );
      props.onClose();
    } catch (err) {
      ctl.setError(err instanceof Error ? err.message : t('editor.saveFailed'));
    } finally {
      ctl.setSaving(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!ctl.detail) return;
    ctl.setDeleting(true);
    ctl.setError(null);
    try {
      await daemonStore.removePartner(ctl.detail.id);
      props.onSaved?.(t('editor.removedCustomMessage', { name: ctl.detail.manifest.name }));
      props.onClose();
    } catch (err) {
      ctl.setError(err instanceof Error ? err.message : t('editor.deleteFailed'));
    } finally {
      ctl.setDeleting(false);
    }
  };

  return { handleSubmit, handleDelete };
}

function PartnerEditorFormBody({
  ctl,
  isReadOnly,
  onSubmit,
}: {
  ctl: ReturnType<typeof usePartnerEditorController>;
  isReadOnly: boolean;
  onSubmit: (e: FormEvent) => void;
}) {
  const { t } = useTranslation('partners');
  if (ctl.loadingDetail) {
    return (
      <div className="mbot-soul-doc__loading">
        <span className="mbot-spinner" aria-hidden="true" />
        <span>{t('editor.loadingFullDetail')}</span>
      </div>
    );
  }
  const isDefaultPartner = ctl.activeMode === 'edit' && isDefaultPartnerId(ctl.detail?.id ?? ctl.draft.id);
  return (
    <form id="mbot-partner-editor-form" className="mbot-pedit-form" onSubmit={onSubmit}>
      {isReadOnly ? (
        <div className="mbot-pedit-readonly-banner">
          <span>
            {ctl.detail?.manifest.guideOnly
              ? t('editor.guideOnlyBanner')
              : t('editor.builtinReadonlyBanner')}
          </span>
          <Button type="button" variant="secondary" size="xs" onClick={ctl.switchToCloneCreate}>{t('profile.cloneCreate')}</Button>
        </div>
      ) : isDefaultPartner ? (
        <div className="mbot-pedit-readonly-banner" role="note">
          <span>{t('editor.defaultPartnerBanner')}</span>
        </div>
      ) : null}
      {ctl.error ? <div className="mbot-pedit-error" role="alert">{ctl.error}</div> : null}
      <PartnerIdentitySection draft={ctl.draft} mode={ctl.activeMode} readOnly={isReadOnly} onPatch={ctl.patchDraft} />
      <PartnerRuntimeSection draft={ctl.draft} readOnly={isReadOnly} onPatch={ctl.patchDraft} />
      <PartnerSoulCodeEditor value={ctl.draft.soulMarkdown} readOnly={isReadOnly} onChange={(next) => ctl.patchDraft({ soulMarkdown: next })} />
      <PartnerToolsSection nativeTools={ctl.draft.nativeTools} readOnly={isReadOnly} onChange={(next) => ctl.patchDraft({ nativeTools: next })} />
      <PartnerGrantsSection draft={ctl.draft} readOnly={isReadOnly} onPatch={ctl.patchDraft} />
      <PartnerMcpEditor rows={ctl.draft.mcpRows} readOnly={isReadOnly} onChange={(next) => ctl.patchDraft({ mcpRows: next })} />
      {ctl.activeMode === 'edit' ? <PartnerAdvancedSection detail={ctl.detail} /> : null}
    </form>
  );
}

interface PartnerDrawerFooterProps {
  activeMode: 'create' | 'edit';
  canDelete: boolean;
  isReadOnly: boolean;
  saving: boolean;
  deleting: boolean;
  onClose: () => void;
  onClone: () => void;
  onDelete: () => void;
}

function PartnerDrawerFooter(props: PartnerDrawerFooterProps) {
  const { t } = useTranslation(['partners', 'common']);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <div className="mbot-pedit-footer-bar">
      <div className="mbot-pedit-footer-bar__left">
        {props.canDelete ? (
          confirmDelete ? (
            <div className="mbot-pedit-section__btns">
              <Button type="button" variant="danger" size="sm" loading={props.deleting} onClick={props.onDelete}>{t('editor.confirmPermanentDelete')}</Button>
              <Button type="button" variant="ghost" size="sm" disabled={props.deleting} onClick={() => setConfirmDelete(false)}>{t('common:cancel')}</Button>
            </div>
          ) : (
            <Button type="button" variant="danger" size="sm" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /><span>{t('editor.deletePartner')}</span></Button>
          )
        ) : null}
      </div>
      <div className="mbot-pedit-footer-bar__right">
        <Button variant="secondary" size="sm" onClick={props.onClose}>{t('common:cancel')}</Button>
        {props.isReadOnly ? (
          <Button variant="cta" size="sm" onClick={props.onClone}><CopyPlus size={14} /><span>{t('advanced.cloneAsTemplate')}</span></Button>
        ) : (
          <Button type="submit" form="mbot-partner-editor-form" variant="cta" size="sm" loading={props.saving}>
            <Save size={14} /><span>{props.activeMode === 'create' ? t('roster.createPartner') : t('editor.saveConfig')}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

function resolveEditorDrawerTitle(
  activeMode: 'create' | 'edit',
  isGuideOnly: boolean,
  isReadOnly: boolean,
  name: string,
): string {
  if (activeMode === 'create') return i18n.t('partners:editor.createDrawerTitle');
  if (isGuideOnly) return i18n.t('partners:editor.inspectGuideDrawerTitle');
  if (isReadOnly) return i18n.t('partners:editor.inspectBuiltinDrawerTitle');
  return i18n.t('partners:editor.editDrawerTitle', { name });
}

export function PartnerEditorDrawer(props: PartnerEditorDrawerProps) {
  const { t } = useTranslation('partners');
  const ctl = usePartnerEditorController(props);
  const isGuideOnly = ctl.activeMode === 'edit' && Boolean(ctl.detail?.manifest.guideOnly);
  const isReadOnly = ctl.activeMode === 'edit' && Boolean(ctl.detail?.readOnly || ctl.detail?.manifest.guideOnly);
  const canDelete = ctl.activeMode === 'edit' && isCustomDeletablePartner(ctl.detail);
  const { handleSubmit, handleDelete } = usePartnerEditorSubmissions(props, ctl, isReadOnly);
  const titleText = resolveEditorDrawerTitle(ctl.activeMode, isGuideOnly, isReadOnly, ctl.draft.name || ctl.draft.id);

  return (
    <Drawer
      open={props.open}
      onClose={props.onClose}
      side="right"
      width={680}
      title={
        <span className="mbot-soul-drawer__title">
          <span>{titleText}</span>
          {ctl.activeMode === 'edit' && ctl.draft.id ? <Badge tone="outline" size="xs" mono>@{ctl.draft.id}</Badge> : null}
          {isGuideOnly ? <Badge tone="outline" size="xs">{t('card.guideOnlyBadge')}</Badge> : null}
        </span>
      }
      subtitle={t('editor.drawerSubtitle')}
      footer={
        <PartnerDrawerFooter
          key={`${ctl.activeMode}-${ctl.detail?.id ?? 'new'}`}
          activeMode={ctl.activeMode}
          canDelete={canDelete}
          isReadOnly={isReadOnly}
          saving={ctl.saving}
          deleting={ctl.deleting}
          onClose={props.onClose}
          onClone={ctl.switchToCloneCreate}
          onDelete={() => void handleDelete()}
        />
      }
    >
      <PartnerEditorFormBody ctl={ctl} isReadOnly={isReadOnly} onSubmit={(e) => void handleSubmit(e)} />
    </Drawer>
  );
}
