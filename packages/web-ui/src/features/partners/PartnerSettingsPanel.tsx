/**
 * Purpose: Cindy-style Master-Detail Partner Settings right panel with centered home menu card and 9 drill-down sub-pages.
 * Context: Embedded in PartnersView right pane; loads PartnerDetailRecord on selection and handles inline edits, saves, Escape back, and delete confirmation.
 * Exports/Usage: Export PartnerSettingsPanel and PartnerSettingsPanelProps from './PartnerSettingsPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts, ./partnerSettingsModel.ts, and sub-page modules.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Brain,
  ChevronRight,
  Clock3,
  CopyPlus,
  FolderCog,
  FolderOpen,
  History,
  Info,
  MessageSquare,
  Pencil,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  UserRound,
} from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PartnerDetailRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import {
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  isCustomDeletablePartner,
  isDefaultPartnerId,
  validatePartnerDraft,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';
import {
  PARTNER_SETTINGS_MENU_ITEMS,
  conversationInvolvesPartner,
  filterPartnerRoutines,
  groupPartnerProjects,
  resolvePartnerMenuSummaries,
  type PartnerSettingsPageId,
  type PartnerSubPageId,
} from './partnerSettingsModel.ts';
import { PartnerPersonalitySubpage, PartnerProfileSubpage } from './PartnerProfileSubpages.tsx';
import {
  PartnerAutomationsSubpage,
  PartnerHistorySubpage,
  PartnerMemorySubpage,
  PartnerProjectsSubpage,
} from './PartnerWorkspaceSubpages.tsx';
import { PartnerModelSubpage } from './PartnerModelSubpage.tsx';
import { PartnerCapabilitiesSubpage } from './PartnerCapabilitiesSubpage.tsx';
import { PartnerEnvironmentBar } from './PartnerEnvironmentBar.tsx';
import { PartnerAdvancedSubpage } from './PartnerAdvancedSubpage.tsx';
import { DeletePartnerConfirmDialog, ResetPartnerConfirmDialog } from './PartnerConfirmDialogs.tsx';

export interface PartnerSettingsPanelProps {
  readonly partner: RegisteredPartnerRecord | null;
  readonly detail: PartnerDetailRecord | null;
  readonly isBundled?: boolean;
  readonly loading: boolean;
  readonly reloading: boolean;
  readonly onReload: () => void;
  readonly onResetBundled?: (partner: RegisteredPartnerRecord) => Promise<void>;
  readonly onOpenDedicatedChat: (partner: RegisteredPartnerRecord) => void;
  readonly onClonePartner: (detail: PartnerDetailRecord) => void;
  readonly onSaved: (partnerId: string) => Promise<void>;
  readonly onDeleted: (partnerId: string) => void;
}

const MENU_ICONS: Record<PartnerSubPageId, ReactNode> = {
  profile: <Info size={16} aria-hidden="true" />,
  personality: <UserRound size={16} aria-hidden="true" />,
  memory: <Brain size={16} aria-hidden="true" />,
  projects: <FolderOpen size={16} aria-hidden="true" />,
  automations: <Clock3 size={16} aria-hidden="true" />,
  model: <Sparkles size={16} aria-hidden="true" />,
  capabilities: <Settings2 size={16} aria-hidden="true" />,
  history: <History size={16} aria-hidden="true" />,
  advanced: <FolderCog size={16} aria-hidden="true" />,
};

function resolvePartnerGuideOnly(
  partner: RegisteredPartnerRecord,
  detail: PartnerDetailRecord | null,
): boolean {
  return Boolean(partner.guideOnly || detail?.manifest.guideOnly);
}

function resolvePartnerReadOnly(
  partner: RegisteredPartnerRecord,
  detail: PartnerDetailRecord | null,
): boolean {
  return Boolean(partner.readOnly || partner.guideOnly || detail?.readOnly || detail?.manifest.guideOnly);
}

function PartnerHeaderBadges({
  name,
  isDefault,
  isGuideOnly,
  isReadOnly,
}: {
  readonly name: string;
  readonly isDefault: boolean;
  readonly isGuideOnly: boolean;
  readonly isReadOnly: boolean;
}) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-cindy-home__title-row">
      <h2 className="mbot-cindy-home__name">{name}</h2>
      {isDefault ? <Badge tone="accent" size="xs">{t('card.defaultBadge')}</Badge> : null}
      {isGuideOnly ? (
        <Badge tone="outline" size="xs">{t('card.guideOnlyBadge')}</Badge>
      ) : isReadOnly ? (
        <Badge tone="outline" size="xs">{t('card.readOnlyBadge')}</Badge>
      ) : null}
    </div>
  );
}

function PartnerHeaderActions({
  isGuideOnly,
  isBundled,
  canClone,
  canDelete,
  reloading,
  partnerName,
  onOpenChat,
  onClone,
  onReload,
  onRequestReset,
  onRequestDelete,
}: {
  readonly isGuideOnly: boolean;
  readonly isBundled: boolean;
  readonly canClone: boolean;
  readonly canDelete: boolean;
  readonly reloading: boolean;
  readonly partnerName: string;
  readonly onOpenChat: () => void;
  readonly onClone: () => void;
  readonly onReload: () => void;
  readonly onRequestReset?: () => void;
  readonly onRequestDelete: () => void;
}) {
  const { t } = useTranslation(['partners', 'common']);
  return (
    <div className="mbot-cindy-home__actions">
      {!isGuideOnly ? (
        <Button type="button" variant="cta" size="sm" onClick={onOpenChat}><MessageSquare size={13} /><span>{t('panel.enterDedicatedChat')}</span></Button>
      ) : canClone ? (
        <Button type="button" variant="cta" size="sm" onClick={onClone}><CopyPlus size={13} /><span>{t('card.cloneToUsable')}</span></Button>
      ) : null}
      <Button type="button" variant="secondary" size="sm" disabled={reloading} onClick={onReload}><RefreshCw size={13} className={reloading ? 'mbot-spin' : ''} /><span>{t('panel.hotReload')}</span></Button>
      {isBundled && !isGuideOnly && onRequestReset ? (
        <Button type="button" variant="secondary" size="sm" disabled={reloading} onClick={onRequestReset} aria-label={t('panel.resetBundledAria', { name: partnerName })}>
          <RotateCcw size={13} />
          <span>{t('panel.reset')}</span>
        </Button>
      ) : null}
      {canDelete ? <Button type="button" variant="ghost" size="sm" className="mbot-cindy-home__delete-btn" onClick={onRequestDelete} aria-label={t('panel.deletePartnerAria', { name: partnerName })}><Trash2 size={13} /><span>{t('common:delete')}</span></Button> : null}
    </div>
  );
}

function PartnerHomeHeader({ partner, detail, isBundled, reloading, onEditProfile, onOpenChat, onClone, onReload, onRequestReset, onRequestDelete }: {
  readonly partner: RegisteredPartnerRecord;
  readonly detail: PartnerDetailRecord | null;
  readonly isBundled: boolean;
  readonly reloading: boolean;
  readonly onEditProfile: () => void;
  readonly onOpenChat: () => void;
  readonly onClone: () => void;
  readonly onReload: () => void;
  readonly onRequestReset?: () => void;
  readonly onRequestDelete: () => void;
}) {
  const { t } = useTranslation('partners');
  const isGuideOnly = resolvePartnerGuideOnly(partner, detail);
  const isReadOnly = resolvePartnerReadOnly(partner, detail);
  const canDelete = !isGuideOnly && isCustomDeletablePartner(detail);
  const avatar = detail?.manifest.avatar ?? detail?.avatar ?? partner.avatar;
  const avatarColor = detail?.manifest.avatarColor ?? detail?.avatarColor ?? partner.avatarColor;

  return (
    <div className="mbot-cindy-home__hero">
      <div className="mbot-cindy-avatar-wrap">
        <EntityAvatar id={partner.partnerId} name={partner.name} avatar={avatar} avatarColor={avatarColor} size="xl" className="mbot-cindy-avatar" />
        <button type="button" className="mbot-cindy-avatar-edit" aria-label={t('panel.editProfileAria')} onClick={onEditProfile}><Pencil size={12} aria-hidden="true" /></button>
      </div>
      <PartnerHeaderBadges name={partner.name} isDefault={isDefaultPartnerId(partner.partnerId)} isGuideOnly={isGuideOnly} isReadOnly={isReadOnly} />
      <div className="mbot-cindy-home__meta">
        <span className="mbot-cindy-home__handle">@{partner.partnerId}</span>
        {partner.description ? <p className="mbot-cindy-home__desc">{partner.description}</p> : null}
      </div>
      <PartnerHeaderActions
        isGuideOnly={isGuideOnly}
        isBundled={isBundled}
        canClone={Boolean(detail)}
        canDelete={canDelete}
        reloading={reloading}
        partnerName={partner.name}
        onOpenChat={onOpenChat}
        onClone={onClone}
        onReload={onReload}
        onRequestReset={onRequestReset}
        onRequestDelete={onRequestDelete}
      />
    </div>
  );
}

const MENU_GROUP_SLICES: readonly (readonly [number, number | undefined])[] = [[0, 3], [3, 7], [7, undefined]];

function PartnerHomeMenuCard({ summaries, onSelectPage }: {
  readonly summaries: Record<PartnerSubPageId, string>;
  readonly onSelectPage: (page: PartnerSubPageId) => void;
}) {
  return (
    <div className="mbot-cindy-menu-groups">
      {MENU_GROUP_SLICES.map(([start, end], idx) => (
        <div key={idx} className="mbot-cindy-menu-card" role="list">
          {PARTNER_SETTINGS_MENU_ITEMS.slice(start, end).map((item) => (
            <button key={item.id} type="button" role="listitem" className="mbot-cindy-menu-row" data-testid={`partner-menu-${item.id}`} onClick={() => onSelectPage(item.id)}>
              <span className="mbot-cindy-menu-row__icon">{MENU_ICONS[item.id]}</span>
              <span className="mbot-cindy-menu-row__label">{item.label}</span>
              <span className="mbot-cindy-menu-row__summary">{summaries[item.id]}</span>
              <ChevronRight size={15} className="mbot-cindy-menu-row__chev" aria-hidden="true" />
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function PartnerSubPageBar({ pageId, dirty, readOnly, saving, onBack, onSave }: {
  readonly pageId: PartnerSubPageId;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly saving: boolean;
  readonly onBack: () => void;
  readonly onSave: () => void;
}) {
  const { t } = useTranslation('partners');
  const meta = PARTNER_SETTINGS_MENU_ITEMS.find((m) => m.id === pageId);
  return (
    <div className="mbot-cindy-subbar">
      <div className="mbot-cindy-subbar__left">
        <Button type="button" variant="ghost" size="sm" onClick={onBack} aria-label={t('panel.backHomeAria')}><ArrowLeft size={14} /><span>{t('panel.back')}</span></Button>
        <h3 className="mbot-cindy-subbar__title">{meta?.label ?? pageId}</h3>
      </div>
      <div className="mbot-cindy-subbar__right">
        {dirty && !readOnly ? <Badge tone="warn" size="xs">{t('panel.unsavedChanges')}</Badge> : null}
        {!readOnly ? <Button type="button" variant={dirty ? 'cta' : 'secondary'} size="sm" disabled={saving || !dirty} onClick={onSave}>{saving ? t('panel.saving') : t('panel.saveChanges')}</Button> : null}
      </div>
    </div>
  );
}

function SubPageBody({ page, partnerId, detail, draft, readOnly, onPatch, onClone, onRequestDelete }: {
  readonly page: PartnerSubPageId;
  readonly partnerId: string;
  readonly detail: PartnerDetailRecord | null;
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
  readonly onClone: () => void;
  readonly onRequestDelete: () => void;
}) {
  switch (page) {
    case 'profile': return <PartnerProfileSubpage draft={draft} readOnly={readOnly} onPatch={onPatch} onClone={onClone} />;
    case 'personality': return <PartnerPersonalitySubpage soulMarkdown={draft.soulMarkdown} readOnly={readOnly} onChange={(soulMarkdown) => onPatch({ soulMarkdown })} />;
    case 'memory': return <PartnerMemorySubpage partnerId={partnerId} detail={detail} />;
    case 'projects': return <PartnerProjectsSubpage partnerId={partnerId} />;
    case 'automations': return <PartnerAutomationsSubpage partnerId={partnerId} />;
    case 'model': return <PartnerModelSubpage partnerId={partnerId} draft={draft} readOnly={readOnly} onPatch={onPatch} />;
    case 'capabilities': return <PartnerCapabilitiesSubpage draft={draft} readOnly={readOnly} onPatch={onPatch} />;
    case 'history': return <PartnerHistorySubpage partnerId={partnerId} />;
    case 'advanced': return <PartnerAdvancedSubpage detail={detail} draft={draft} readOnly={readOnly} onPatch={onPatch} onClone={onClone} onRequestDelete={onRequestDelete} />;
  }
}

function usePartnerPanelState(
  partner: RegisteredPartnerRecord | null,
  detail: PartnerDetailRecord | null,
  onSaved: (partnerId: string) => Promise<void>,
  onDeleted: (partnerId: string) => void,
) {
  const [page, setPage] = useState<PartnerSettingsPageId>('home');
  const [draft, setDraft] = useState<PartnerEditorDraft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  useEffect(() => { setPage('home'); setError(null); setDirty(false); setConfirmDeleteOpen(false); setConfirmResetOpen(false); }, [partner?.partnerId]);
  useEffect(() => { setDraft(detail ? detailToPartnerDraft(detail) : null); setDirty(false); }, [detail]);
  useEffect(() => {
    if (page === 'home') return;
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || ev.isComposing || confirmDeleteOpen) return;
      ev.preventDefault();
      ev.stopPropagation();
      setPage('home');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [page, confirmDeleteOpen]);

  const patchDraft = (patch: Partial<PartnerEditorDraft>): void => { setDraft((p) => (p ? { ...p, ...patch } : p)); setDirty(true); setError(null); };
  const saveDraft = async (): Promise<void> => {
    if (!draft || !partner || saving || resolvePartnerReadOnly(partner, detail)) return;
    const err = validatePartnerDraft(draft, 'edit');
    if (err) { setError(err); return; }
    setSaving(true);
    setError(null);
    try { await daemonStore.savePartner('edit', draftToUpsertPartnerInput(draft, 'edit'), partner.partnerId); setDirty(false); await onSaved(partner.partnerId); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };
  const confirmDelete = async (): Promise<void> => {
    if (!partner) return;
    setSaving(true);
    try { await daemonStore.removePartner(partner.partnerId); setConfirmDeleteOpen(false); onDeleted(partner.partnerId); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };
  return { page, setPage, draft, dirty, saving, error, confirmDeleteOpen, setConfirmDeleteOpen, confirmResetOpen, setConfirmResetOpen, patchDraft, saveDraft, confirmDelete };
}

function usePartnerMenuSummaries(partner: RegisteredPartnerRecord | null, draft: PartnerEditorDraft | null) {
  const conversations = useDaemonStore((s) => s.conversations);
  const routines = useDaemonStore((s) => s.routines);
  const blackboardByConv = useDaemonStore((s) => s.blackboardByConv);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const defaultStartupModel = useDaemonStore((s) => s.settings.defaultStartupModel);

  return useMemo(() => {
    if (!partner || !draft) return null;
    const partnerConvs = conversations.filter((c) => conversationInvolvesPartner(c, partner.partnerId));
    const projects = groupPartnerProjects(conversations, partner.partnerId);
    const matchedRoutines = filterPartnerRoutines(routines, partner.partnerId);
    let digestCount = 0;
    for (const c of partnerConvs) digestCount += blackboardByConv[c.id]?.digests.filter((d) => d.status === 'active').length ?? 0;
    return resolvePartnerMenuSummaries({
      partner,
      draft,
      projectGroupsCount: projects.length,
      conversationCount: partnerConvs.length,
      routines: matchedRoutines,
      memoryDigestCount: digestCount,
      smartRoutes,
      modelsCatalog,
      defaultStartupModel,
    });
  }, [partner, draft, conversations, routines, blackboardByConv, smartRoutes, modelsCatalog, defaultStartupModel]);
}

function PartnerSubViewShell(props: {
  readonly page: PartnerSettingsPageId;
  readonly partnerId: string;
  readonly detail: PartnerDetailRecord | null;
  readonly draft: PartnerEditorDraft | null;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onBack: () => void;
  readonly onSave: () => void;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
  readonly onClone: () => void;
  readonly onRequestDelete: () => void;
}) {
  const { t } = useTranslation('partners');
  const { page, partnerId, detail, draft, dirty, readOnly, loading, saving, error, onBack, onSave, onPatch, onClone, onRequestDelete } = props;
  const subPageId: PartnerSubPageId = page === 'home' ? 'profile' : page;
  return (
    <div className="mbot-cindy-subshell">
      <PartnerSubPageBar pageId={subPageId} dirty={dirty} readOnly={readOnly} saving={saving} onBack={onBack} onSave={onSave} />
      {error ? <div className="mbot-pedit-error" role="alert">{error}</div> : null}
      {loading || !draft ? <div className="mbot-pedit-hint">{t('panel.loadingDetail')}</div> : (
        <SubPageBody page={subPageId} partnerId={partnerId} detail={detail} draft={draft} readOnly={readOnly} onPatch={onPatch} onClone={onClone} onRequestDelete={onRequestDelete} />
      )}
    </div>
  );
}

export function PartnerSettingsPanel({
  partner,
  detail,
  isBundled = false,
  loading,
  reloading,
  onReload,
  onResetBundled,
  onOpenDedicatedChat,
  onClonePartner,
  onSaved,
  onDeleted,
}: PartnerSettingsPanelProps) {
  const { t } = useTranslation('partners');
  const st = usePartnerPanelState(partner, detail, onSaved, onDeleted);
  const summaries = usePartnerMenuSummaries(partner, st.draft);

  if (!partner) {
    return <div className="mbot-cindy-empty"><p>{t('panel.emptySelection')}</p></div>;
  }

  const isReadOnly = resolvePartnerReadOnly(partner, detail);
  const handlePatch = (patch: Partial<PartnerEditorDraft>): void => { if (!isReadOnly) st.patchDraft(patch); };
  const handleSave = (): void => { if (!isReadOnly) void st.saveDraft(); };
  const handleClone = (): void => { if (detail) onClonePartner(detail); };
  const handleConfirmReset = async (): Promise<void> => {
    if (!onResetBundled) return;
    await onResetBundled(partner);
    st.setConfirmResetOpen(false);
  };

  return (
    <div className="mbot-cindy-detail">
      {st.page === 'home' && summaries ? (
        <div className="mbot-cindy-home">
          <PartnerHomeHeader partner={partner} detail={detail} isBundled={isBundled} reloading={reloading} onEditProfile={() => st.setPage('profile')} onOpenChat={() => onOpenDedicatedChat(partner)} onClone={handleClone} onReload={onReload} onRequestReset={onResetBundled ? () => st.setConfirmResetOpen(true) : undefined} onRequestDelete={() => st.setConfirmDeleteOpen(true)} />
          {detail ? <PartnerEnvironmentBar partner={partner} detail={detail} readOnly={isReadOnly} onSaved={onSaved} /> : null}
          {st.error ? <div className="mbot-pedit-error" role="alert">{st.error}</div> : null}
          <PartnerHomeMenuCard summaries={summaries} onSelectPage={st.setPage} />
        </div>
      ) : (
        <PartnerSubViewShell page={st.page} partnerId={partner.partnerId} detail={detail} draft={st.draft} dirty={st.dirty} readOnly={isReadOnly} loading={loading} saving={st.saving} error={st.error} onBack={() => st.setPage('home')} onSave={handleSave} onPatch={handlePatch} onClone={handleClone} onRequestDelete={() => st.setConfirmDeleteOpen(true)} />
      )}
      <ResetPartnerConfirmDialog partner={partner} open={st.confirmResetOpen} saving={reloading} onClose={() => st.setConfirmResetOpen(false)} onConfirm={() => void handleConfirmReset()} />
      <DeletePartnerConfirmDialog partner={partner} open={st.confirmDeleteOpen} saving={st.saving} onClose={() => st.setConfirmDeleteOpen(false)} onConfirm={() => void st.confirmDelete()} />
    </div>
  );
}
