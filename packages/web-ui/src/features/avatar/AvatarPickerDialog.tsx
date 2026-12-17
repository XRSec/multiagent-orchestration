/**
 * Purpose: Shared 4-tab AvatarPickerDialog for Partners and Group Chats (built-in icons, shared media library, upload/paste/URL fetch, emoji/hue).
 * Context: Uses Dialog primitive, EntityAvatar / GroupAvatar preview, mediaClient CRUD, and AvatarCropCanvas.
 * Exports/Usage: Export AvatarPickerDialog, AvatarPickerDialogProps, AvatarPickerTabId, AVATAR_PICKER_TABS, and resolveInitialPickerTab.
 * Prerequisites: React 19, lucide-react, ../../api/mediaClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./avatarValue.ts.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { deleteMediaImage, listMediaImages } from '../../api/mediaClient.ts';
import { Badge, Button, Dialog, Input } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord, ManagedMediaImageRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { AvatarCropCanvas } from './AvatarCropCanvas.tsx';
import { extractClipboardImageFile } from './avatarImageProcessor.ts';
import {
  AVATAR_HUES, AVATAR_HUE_LABELS, CURATED_AVATAR_EMOJIS,
  buildBuiltinIconUri, isSingleGraphemeEmoji, parseAvatarValue,
  resolveAvatarHue, type AvatarHue,
} from './avatarValue.ts';
import { AVATAR_ICON_CATEGORIES, BUILTIN_AVATAR_ICON_META, BuiltinAvatarIcon } from './builtinAvatarIcons.tsx';
import { EntityAvatar } from './EntityAvatar.tsx';
import { GroupAvatar } from './GroupAvatar.tsx';
import './avatar.css';

export type AvatarPickerTabId = 'icons' | 'library' | 'upload' | 'emoji';

export const AVATAR_PICKER_TABS: readonly { readonly id: AvatarPickerTabId; readonly label: string }[] = [
  { id: 'icons', get label() { return i18n.t('common:avatar.tabs.icons'); } },
  { id: 'library', get label() { return i18n.t('common:avatar.tabs.library'); } },
  { id: 'upload', get label() { return i18n.t('common:avatar.tabs.upload'); } },
  { id: 'emoji', get label() { return i18n.t('common:avatar.tabs.emoji'); } },
];

export interface AvatarPickerDialogProps {
  readonly open: boolean;
  readonly mode: 'partner' | 'group';
  readonly entityId: string;
  readonly entityName: string;
  readonly currentAvatar?: string | null;
  readonly currentAvatarColor?: string | null;
  readonly groupPreviewConversation?: Pick<ConversationRecord, 'id' | 'title' | 'members' | 'meta'>;
  readonly partners?: readonly RegisteredPartnerRecord[];
  readonly defaultTab?: AvatarPickerTabId;
  readonly onClose: () => void;
  readonly onApply: (next: { readonly avatar: string | null; readonly avatarColor: AvatarHue | null }) => Promise<void> | void;
}

export function resolveInitialPickerTab(currentAvatar?: string | null): AvatarPickerTabId {
  const parsed = parseAvatarValue(currentAvatar);
  if (parsed.kind === 'media') return 'library';
  if (parsed.kind === 'emoji') return 'emoji';
  return 'icons';
}

function HueSwatchPicker({ selectedHue, onSelect }: { readonly selectedHue: AvatarHue; readonly onSelect: (hue: AvatarHue) => void }) {
  const { t } = useTranslation('common');
  return (
    <div>
      <div className="mbot-apicker__section-label" style={{ marginBottom: 6 }}>{t('avatar.picker.backgroundColor')}</div>
      <div className="mbot-apicker__hues" role="radiogroup" aria-label={t('avatar.picker.chooseBackgroundAria')}>
        {AVATAR_HUES.map((hue) => {
          const active = selectedHue === hue;
          const hueLabel = t(`avatar.hues.${hue}`);
          return (
            <button
              key={hue} type="button" role="radio" aria-checked={active}
              aria-label={hueLabel} title={hueLabel}
              data-testid={`avatar-hue-${hue}`}
              className={`mbot-apicker__hue-btn${active ? ' mbot-apicker__hue-btn--active' : ''}`}
              style={{ backgroundColor: `var(--mbot-avatar-${hue}-bg)`, color: `var(--mbot-avatar-${hue}-fg)` }}
              onClick={() => onSelect(hue)}
            >
              {active ? <Check size={13} strokeWidth={2.5} aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function IconsTabPanel({ selectedAvatar, selectedHue, onSelectAvatar, onSelectHue }: {
  readonly selectedAvatar: string | null;
  readonly selectedHue: AvatarHue;
  readonly onSelectAvatar: (uri: string) => void;
  readonly onSelectHue: (hue: AvatarHue) => void;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="mbot-apicker__panel" data-testid="avatar-tab-panel-icons">
      <HueSwatchPicker selectedHue={selectedHue} onSelect={onSelectHue} />
      <div className="mbot-apicker__icon-groups">
        {AVATAR_ICON_CATEGORIES.map((cat) => (
          <div key={cat.id}>
            <div className="mbot-apicker__section-label" style={{ marginBottom: 5 }}>{t(`avatar.categories.${cat.id}`)}</div>
            <div className="mbot-apicker__icon-grid">
              {BUILTIN_AVATAR_ICON_META.filter((m) => m.category === cat.id).map((item) => {
                const uri = buildBuiltinIconUri(item.id);
                return (
                  <button
                    key={item.id} type="button" data-testid={`avatar-icon-choice-${item.id}`}
                    className={`mbot-apicker__icon-btn${selectedAvatar === uri ? ' mbot-apicker__icon-btn--active' : ''}`}
                    onClick={() => onSelectAvatar(uri)}
                  >
                    <BuiltinAvatarIcon iconId={item.id} size={20} />
                    <span className="mbot-apicker__icon-label">{t(`avatar.icons.${item.id}`)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function LibraryImageCard({ img, active, deleting, onSelect, onDelete }: {
  readonly img: ManagedMediaImageRecord;
  readonly active: boolean;
  readonly deleting: boolean;
  readonly onSelect: () => void;
  readonly onDelete: () => void;
}) {
  const { t } = useTranslation('common');
  const inUse = img.refCount > 0;
  return (
    <div className={`mbot-apicker__lib-card${active ? ' mbot-apicker__lib-card--active' : ''}`} data-testid={`avatar-library-item-${img.hash}`}>
      <button type="button" className="mbot-apicker__lib-pick" aria-label={t('avatar.picker.pickImageAria', { label: img.label || img.hash.slice(0, 8) })} onClick={onSelect}>
        <EntityAvatar id={img.hash} name={img.label || 'avatar'} avatar={img.url} size="lg" />
      </button>
      <div className="mbot-apicker__lib-meta">
        <Badge tone={inUse ? 'info' : 'neutral'} size="xs">{t('avatar.picker.refCountBadge', { count: img.refCount })}</Badge>
        <button
          type="button" className="mbot-apicker__lib-del" disabled={inUse || deleting}
          title={t(inUse ? 'avatar.picker.inUseCannotDelete' : 'avatar.picker.deleteUnusedImage')}
          aria-label={inUse ? t('avatar.picker.inUseCannotDeleteAria') : t('avatar.picker.deleteImageAria', { hash: img.hash.slice(0, 8) })}
          data-testid={`avatar-library-delete-${img.hash}`} onClick={onDelete}
        >
          <Trash2 size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function LibraryTabPanel({
  images, loading, error, selectedAvatar, deletingHash, onRefresh, onSelectImage, onDeleteImage, onGoUpload,
}: {
  readonly images: readonly ManagedMediaImageRecord[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly selectedAvatar: string | null;
  readonly deletingHash: string | null;
  readonly onRefresh: () => void;
  readonly onSelectImage: (img: ManagedMediaImageRecord) => void;
  readonly onDeleteImage: (img: ManagedMediaImageRecord) => void;
  readonly onGoUpload: () => void;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="mbot-apicker__panel" data-testid="avatar-tab-panel-library">
      <div className="mbot-apicker__lib-toolbar">
        <span className="mbot-apicker__section-label">{t('avatar.picker.sharedLibraryHint')}</span>
        <div style={{ display: 'inline-flex', gap: 6 }}>
          <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={onRefresh} aria-label={t('avatar.picker.refreshLibraryAria')}>
            <RefreshCw size={12} className={loading ? 'mbot-spin' : ''} aria-hidden="true" />
          </Button>
          <Button type="button" variant="secondary" size="xs" data-testid="avatar-library-upload-btn" onClick={onGoUpload}>
            <Upload size={12} aria-hidden="true" /><span>{t('avatar.picker.uploadNewImage')}</span>
          </Button>
        </div>
      </div>
      {error ? <div className="mbot-apicker__error" role="alert">{error}</div> : null}
      {loading && images.length === 0 ? (
        <div className="mbot-apicker__empty">{t('avatar.picker.loadingLibrary')}</div>
      ) : images.length === 0 ? (
        <div className="mbot-apicker__empty">{t('avatar.picker.emptyLibrary')}</div>
      ) : (
        <div className="mbot-apicker__lib-grid">
          {images.map((img) => (
            <LibraryImageCard
              key={img.hash} img={img} active={selectedAvatar === img.url}
              deleting={deletingHash === img.hash} onSelect={() => onSelectImage(img)} onDelete={() => onDeleteImage(img)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function EmojiTabPanel({ selectedAvatar, selectedHue, onSelectEmoji, onSelectHue }: {
  readonly selectedAvatar: string | null;
  readonly selectedHue: AvatarHue;
  readonly onSelectEmoji: (emoji: string) => void;
  readonly onSelectHue: (hue: AvatarHue) => void;
}) {
  const { t } = useTranslation('common');
  const [customInput, setCustomInput] = useState('');
  const [inputErr, setInputErr] = useState<string | null>(null);
  const handleApplyCustom = () => {
    const trimmed = customInput.trim();
    if (!isSingleGraphemeEmoji(trimmed)) { setInputErr(t('avatar.picker.invalidEmoji')); return; }
    setInputErr(null);
    onSelectEmoji(trimmed);
  };
  return (
    <div className="mbot-apicker__panel" data-testid="avatar-tab-panel-emoji">
      <HueSwatchPicker selectedHue={selectedHue} onSelect={onSelectHue} />
      <div className="mbot-apicker__emoji-grid">
        {CURATED_AVATAR_EMOJIS.map((emoji) => (
          <button
            key={emoji} type="button" data-testid={`avatar-emoji-${emoji}`}
            className={`mbot-apicker__emoji-btn${selectedAvatar === emoji ? ' mbot-apicker__emoji-btn--active' : ''}`}
            onClick={() => { setInputErr(null); onSelectEmoji(emoji); }}
          >
            {emoji}
          </button>
        ))}
      </div>
      <div className="mbot-apicker__custom-emoji-row">
        <Input
          size="sm" value={customInput} placeholder={t('avatar.picker.customEmojiPlaceholder')} aria-label={t('avatar.picker.customEmojiAria')}
          onChange={(e) => { setInputErr(null); setCustomInput(e.target.value); }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleApplyCustom(); } }}
        />
        <Button type="button" variant="secondary" size="sm" onClick={handleApplyCustom}>{t('avatar.picker.useEmoji')}</Button>
      </div>
      {inputErr ? <div className="mbot-apicker__error" role="alert">{inputErr}</div> : null}
    </div>
  );
}

function PickerHeroPreview({
  mode, entityId, entityName, draftAvatar, draftHue, groupPreviewConversation, partners, onReset,
}: {
  readonly mode: 'partner' | 'group';
  readonly entityId: string;
  readonly entityName: string;
  readonly draftAvatar: string | null;
  readonly draftHue: AvatarHue;
  readonly groupPreviewConversation?: Pick<ConversationRecord, 'id' | 'title' | 'members' | 'meta'>;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly onReset: () => void;
}) {
  const { t } = useTranslation('common');
  const showGroupCollage = mode === 'group' && !draftAvatar && groupPreviewConversation;
  return (
    <div className="mbot-apicker__hero">
      <div className="mbot-apicker__hero-left">
        {showGroupCollage ? (
          <GroupAvatar conversation={{ ...groupPreviewConversation, meta: { ...groupPreviewConversation.meta, avatar: null, avatarColor: draftHue } }} partners={partners} size="xl" />
        ) : (
          <EntityAvatar id={entityId} name={entityName} avatar={draftAvatar} avatarColor={draftHue} size="xl" />
        )}
        <div className="mbot-apicker__hero-text">
          <span className="mbot-apicker__hero-name">{entityName || entityId}</span>
          <span className="mbot-apicker__hero-sub">{t(mode === 'group' ? 'avatar.picker.groupAvatarSub' : 'avatar.picker.partnerAvatarSub')}</span>
        </div>
      </div>
      <Button type="button" variant="ghost" size="xs" data-testid="avatar-picker-reset-btn" onClick={onReset}>
        <RotateCcw size={12} aria-hidden="true" />
        <span>{t(mode === 'group' ? 'avatar.picker.restoreGroupCollage' : 'avatar.picker.restoreDefault')}</span>
      </Button>
    </div>
  );
}

function usePickerMediaLibrary(open: boolean, activeTab: AvatarPickerTabId, daemonBaseUrl: string, draftAvatar: string | null, setDraftAvatar: (v: string | null) => void) {
  const [images, setImages] = useState<ManagedMediaImageRecord[]>([]);
  const [libLoading, setLibLoading] = useState(false);
  const [libError, setLibError] = useState<string | null>(null);
  const [deletingHash, setDeletingHash] = useState<string | null>(null);
  const loadLibrary = useCallback(async () => {
    setLibLoading(true);
    setLibError(null);
    try { setImages(await listMediaImages({ baseUrl: daemonBaseUrl })); }
    catch (err) { setLibError(err instanceof Error ? err.message : i18n.t('common:avatar.picker.loadLibraryFailed')); }
    finally { setLibLoading(false); }
  }, [daemonBaseUrl]);
  useEffect(() => { if (open && activeTab === 'library') void loadLibrary(); }, [open, activeTab, loadLibrary]);
  const handleDeleteImage = async (img: ManagedMediaImageRecord) => {
    if (img.refCount > 0 || deletingHash) return;
    setDeletingHash(img.hash);
    setLibError(null);
    try {
      await deleteMediaImage(img.hash, { baseUrl: daemonBaseUrl });
      setImages((prev) => prev.filter((item) => item.hash !== img.hash));
      if (draftAvatar === img.url) setDraftAvatar(null);
    } catch (err) { setLibError(err instanceof Error ? err.message : i18n.t('common:avatar.picker.deleteImageFailed')); }
    finally { setDeletingHash(null); }
  };
  return { images, setImages, libLoading, libError, setLibError, deletingHash, loadLibrary, handleDeleteImage };
}

function useDialogImagePaste(
  open: boolean,
  onPastedFile: (file: File) => void,
  onSwitchToUpload: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent): void => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const isTextField = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';
      if (isTextField && e.clipboardData?.getData('text/plain')) return;
      const file = extractClipboardImageFile(e.clipboardData);
      if (!file) return;
      e.preventDefault();
      onPastedFile(file);
      onSwitchToUpload();
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open, onPastedFile, onSwitchToUpload]);
}

function useAvatarPickerState(props: AvatarPickerDialogProps) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [activeTab, setActiveTab] = useState<AvatarPickerTabId>(() => props.defaultTab ?? resolveInitialPickerTab(props.currentAvatar));
  const [draftAvatar, setDraftAvatar] = useState<string | null>(props.currentAvatar ?? null);
  const [draftHue, setDraftHue] = useState<AvatarHue>(() => resolveAvatarHue(props.entityId || props.entityName, props.currentAvatarColor));
  const [pastedFile, setPastedFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const lib = usePickerMediaLibrary(props.open, activeTab, daemonBaseUrl, draftAvatar, setDraftAvatar);
  const switchToUpload = useCallback(() => setActiveTab('upload'), []);

  useEffect(() => {
    if (!props.open) { setPastedFile(null); return; }
    setActiveTab(props.defaultTab ?? resolveInitialPickerTab(props.currentAvatar));
    setDraftAvatar(props.currentAvatar ?? null);
    setDraftHue(resolveAvatarHue(props.entityId || props.entityName, props.currentAvatarColor));
    setPastedFile(null);
    lib.setLibError(null);
  }, [props.open, props.defaultTab, props.currentAvatar, props.currentAvatarColor, props.entityId, props.entityName]);

  useDialogImagePaste(props.open, setPastedFile, switchToUpload);

  const handleApply = async () => {
    if (saving) return;
    setSaving(true);
    try { await props.onApply({ avatar: draftAvatar, avatarColor: draftHue }); props.onClose(); }
    finally { setSaving(false); }
  };

  return { activeTab, setActiveTab, draftAvatar, setDraftAvatar, draftHue, setDraftHue, pastedFile, setPastedFile, saving, handleApply, ...lib };
}

function PickerTabContent({ st, entityName, entityId }: {
  readonly st: ReturnType<typeof useAvatarPickerState>;
  readonly entityName: string;
  readonly entityId: string;
}) {
  if (st.activeTab === 'icons') {
    return <IconsTabPanel selectedAvatar={st.draftAvatar} selectedHue={st.draftHue} onSelectAvatar={st.setDraftAvatar} onSelectHue={st.setDraftHue} />;
  }
  if (st.activeTab === 'library') {
    return (
      <LibraryTabPanel
        images={st.images} loading={st.libLoading} error={st.libError} selectedAvatar={st.draftAvatar} deletingHash={st.deletingHash}
        onRefresh={() => void st.loadLibrary()} onSelectImage={(img) => st.setDraftAvatar(img.url)}
        onDeleteImage={(img) => void st.handleDeleteImage(img)} onGoUpload={() => st.setActiveTab('upload')}
      />
    );
  }
  if (st.activeTab === 'upload') {
    return (
      <AvatarCropCanvas
        defaultLabel={entityName || entityId}
        initialFile={st.pastedFile}
        onConsumeInitialFile={() => st.setPastedFile(null)}
        onUploaded={(img) => {
          st.setDraftAvatar(img.url);
          st.setImages((prev) => [img, ...prev.filter((item) => item.hash !== img.hash)]);
          st.setActiveTab('library');
        }}
        onCancel={() => st.setActiveTab('library')}
      />
    );
  }
  return <EmojiTabPanel selectedAvatar={st.draftAvatar} selectedHue={st.draftHue} onSelectEmoji={st.setDraftAvatar} onSelectHue={st.setDraftHue} />;
}

export function AvatarPickerDialog(props: AvatarPickerDialogProps) {
  const { t } = useTranslation('common');
  const storePartners = useDaemonStore((s) => s.partners);
  const partners = props.partners ?? storePartners;
  const st = useAvatarPickerState(props);

  return (
    <Dialog
      open={props.open}
      onClose={() => !st.saving && props.onClose()}
      maxWidth="md"
      title={t(props.mode === 'group' ? 'avatar.picker.changeGroupTitle' : 'avatar.picker.changePartnerTitle')}
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={st.saving} onClick={props.onClose}>{t('cancel')}</Button>
          <Button type="button" variant="cta" size="sm" loading={st.saving} data-testid="avatar-picker-apply-btn" onClick={() => void st.handleApply()}>{t('avatar.picker.applyAvatar')}</Button>
        </>
      }
    >
      <div className="mbot-apicker" data-testid="avatar-picker-dialog">
        <PickerHeroPreview
          mode={props.mode} entityId={props.entityId} entityName={props.entityName}
          draftAvatar={st.draftAvatar} draftHue={st.draftHue} groupPreviewConversation={props.groupPreviewConversation} partners={partners}
          onReset={() => { st.setDraftAvatar(null); st.setDraftHue(resolveAvatarHue(props.entityId || props.entityName, null)); }}
        />
        <div className="mbot-apicker__tabs" role="tablist" aria-label={t('avatar.picker.sourceTabsAria')}>
          {AVATAR_PICKER_TABS.map((tab) => (
            <button
              key={tab.id} type="button" role="tab" aria-selected={st.activeTab === tab.id} data-testid={`avatar-tab-${tab.id}`}
              className={`mbot-apicker__tab${st.activeTab === tab.id ? ' mbot-apicker__tab--active' : ''}`}
              onClick={() => st.setActiveTab(tab.id)}
            >
              {t(`avatar.tabs.${tab.id}`)}
            </button>
          ))}
        </div>
        <PickerTabContent st={st} entityName={props.entityName} entityId={props.entityId} />
      </div>
    </Dialog>
  );
}
