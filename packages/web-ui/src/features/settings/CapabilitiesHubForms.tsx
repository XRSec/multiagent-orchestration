/**
 * Purpose: Dialog modal editors and runtime capability inspector for the Capabilities Hub.
 * Context: Re-exports CapabilitiesHeader & AbstractCapabilityCard from CapabilitiesHubCards.tsx; keeps <= 280L and CC <= 10.
 * Exports/Usage: Export SkillFormState, McpFormState, CapabilityFeedback, CapabilitiesHeader, AbstractCapabilityCard, SkillEditorDialog, McpEditorDialog, RuntimeCapabilityDialog.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../components/ui/index.ts, ../file-viewer/index.ts, ./capabilitiesModel.ts.
 */
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Download, ExternalLink, Users } from 'lucide-react';
import { Badge, Button, Dialog, Input, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import type { RegisteredPartnerRecord, SkillPoolKind } from '../../types/index.ts';
import { openFileViewer } from '../file-viewer/index.ts';
import { copyTextToClipboard } from '../sidebar/conversationRowActions.ts';
import {
  AbstractCapabilityCard,
  CapabilitiesHeader,
  formatCardSubtitle,
} from './CapabilitiesHubCards.tsx';
import { SkillPoolTargetFields } from './CapabilitiesImportDialogs.tsx';
import type { AbstractCapabilityItem } from './capabilitiesModel.ts';

export { AbstractCapabilityCard, CapabilitiesHeader };

export interface SkillFormState {
  mode: 'create' | 'edit';
  id: string;
  name: string;
  description: string;
  content: string;
  pool?: SkillPoolKind;
  partnerId?: string;
}

export interface McpFormState {
  mode: 'create' | 'edit';
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  argsText: string;
  url: string;
}

export type CapabilityFeedback = { kind: 'ok' | 'danger'; text: string } | null;

function SkillEditorFormBody({
  form,
  partners,
  saving,
  onChange,
  onSubmit,
}: {
  readonly form: SkillFormState;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly saving: boolean;
  readonly onChange: (next: SkillFormState) => void;
  readonly onSubmit: (e: FormEvent) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <form id="mbot-cap-skill-form" className="mbot-cap-modal-form" onSubmit={onSubmit}>
      <div className="mbot-cap-form__row">
        <Input size="sm" placeholder={t('capabilities.dialogs.skillIdPlaceholder')} aria-label={t('capabilities.dialogs.skillIdAria')} value={form.id} disabled={form.mode === 'edit'} onChange={(e) => onChange({ ...form, id: e.target.value })} />
        <Input size="sm" placeholder={t('capabilities.dialogs.skillNamePlaceholder')} aria-label={t('capabilities.dialogs.skillNameAria')} value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })} />
      </div>
      {form.mode === 'create' ? (
        <SkillPoolTargetFields
          pool={form.pool ?? 'global'}
          partnerId={form.partnerId ?? ''}
          partners={partners}
          disabled={saving}
          onPoolChange={(pool) => onChange({ ...form, pool })}
          onPartnerChange={(partnerId) => onChange({ ...form, partnerId })}
        />
      ) : (
        <div className="mbot-cap-pool-edit-row">
          <span className="mbot-cap-pool-label">{t('capabilities.dialogs.skillPoolLabel')}</span>
          <Badge tone={form.pool === 'bot' ? 'info' : 'outline'} size="xs">
            {form.pool === 'bot' ? t('capabilities.dialogs.skillPoolBot') : t('capabilities.dialogs.skillPoolGlobal')}
          </Badge>
        </div>
      )}
      <Input size="sm" placeholder={t('capabilities.dialogs.skillDescPlaceholder')} aria-label={t('capabilities.dialogs.skillDescAria')} value={form.description} onChange={(e) => onChange({ ...form, description: e.target.value })} />
      <Textarea rows={6} placeholder={t('capabilities.dialogs.skillBodyPlaceholder')} aria-label={t('capabilities.dialogs.skillBodyAria')} value={form.content} onChange={(e) => onChange({ ...form, content: e.target.value })} />
    </form>
  );
}

export function SkillEditorDialog({
  form,
  partners = [],
  saving,
  onChange,
  onClose,
  onSubmit,
}: {
  readonly form: SkillFormState | null;
  readonly partners?: readonly RegisteredPartnerRecord[];
  readonly saving: boolean;
  readonly onChange: (next: SkillFormState) => void;
  readonly onClose: () => void;
  readonly onSubmit: (e: FormEvent) => void;
}) {
  const { t } = useTranslation('settings');
  const title = form?.mode === 'edit'
    ? t('capabilities.dialogs.editSkillTitle', { name: form.name || form.id })
    : t('capabilities.dialogs.createSkillTitle');
  return (
    <Dialog
      open={form !== null}
      onClose={() => !saving && onClose()}
      title={title}
      description={t('capabilities.dialogs.skillDialogDesc')}
      maxWidth="md"
      footer={
        form ? (
          <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('capabilities.dialogs.cancelBtn')}</Button>
            <Button type="submit" form="mbot-cap-skill-form" variant="cta" size="sm" loading={saving}>
              {form.mode === 'create' ? t('capabilities.dialogs.createSkillBtn') : t('capabilities.dialogs.saveChangesBtn')}
            </Button>
          </div>
        ) : null
      }
    >
      {form ? <SkillEditorFormBody form={form} partners={partners} saving={saving} onChange={onChange} onSubmit={onSubmit} /> : null}
    </Dialog>
  );
}

function McpEditorFormBody({ form, onChange, onSubmit }: { readonly form: McpFormState; readonly onChange: (next: McpFormState) => void; readonly onSubmit: (e: FormEvent) => void }) {
  const { t } = useTranslation('settings');
  return (
    <form id="mbot-cap-mcp-form" className="mbot-cap-modal-form" onSubmit={onSubmit}>
      <div className="mbot-cap-form__row">
        <Input size="sm" placeholder={t('capabilities.dialogs.mcpNamePlaceholder')} aria-label={t('capabilities.dialogs.mcpNameAria')} value={form.name} disabled={form.mode === 'edit'} onChange={(e) => onChange({ ...form, name: e.target.value })} />
        <SegmentedControl size="xs" ariaLabel={t('capabilities.dialogs.mcpTransportAria')} options={[{ value: 'stdio', label: 'stdio' }, { value: 'http', label: 'http' }]} value={form.transport} onChange={(transport) => onChange({ ...form, transport })} />
      </div>
      {form.transport === 'http' ? (
        <Input size="sm" placeholder={t('capabilities.dialogs.mcpUrlPlaceholder')} aria-label={t('capabilities.dialogs.mcpUrlAria')} value={form.url} onChange={(e) => onChange({ ...form, url: e.target.value })} />
      ) : (
        <div className="mbot-cap-form__row">
          <Input size="sm" placeholder={t('capabilities.dialogs.mcpCmdPlaceholder')} aria-label={t('capabilities.dialogs.mcpCmdAria')} value={form.command} onChange={(e) => onChange({ ...form, command: e.target.value })} />
          <Input size="sm" placeholder={t('capabilities.dialogs.mcpArgsPlaceholder')} aria-label={t('capabilities.dialogs.mcpArgsAria')} value={form.argsText} onChange={(e) => onChange({ ...form, argsText: e.target.value })} />
        </div>
      )}
    </form>
  );
}

export function McpEditorDialog({
  form,
  saving,
  onChange,
  onClose,
  onSubmit,
}: {
  readonly form: McpFormState | null;
  readonly saving: boolean;
  readonly onChange: (next: McpFormState) => void;
  readonly onClose: () => void;
  readonly onSubmit: (e: FormEvent) => void;
}) {
  const { t } = useTranslation('settings');
  const title = form?.mode === 'edit' ? t('capabilities.dialogs.editMcpTitle', { name: form.name }) : t('capabilities.dialogs.createMcpTitle');
  return (
    <Dialog
      open={form !== null}
      onClose={() => !saving && onClose()}
      title={title}
      description={t('capabilities.dialogs.mcpDialogDesc')}
      maxWidth="md"
      footer={
        form ? (
          <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('capabilities.dialogs.cancelBtn')}</Button>
            <Button type="submit" form="mbot-cap-mcp-form" variant="cta" size="sm" loading={saving}>
              {form.mode === 'create' ? t('capabilities.dialogs.addMcpBtn') : t('capabilities.dialogs.saveChangesBtn')}
            </Button>
          </div>
        ) : null
      }
    >
      {form ? <McpEditorFormBody form={form} onChange={onChange} onSubmit={onSubmit} /> : null}
    </Dialog>
  );
}

function InspectDialogPathRow({
  item,
  onOpenFile,
}: {
  readonly item: AbstractCapabilityItem;
  readonly onOpenFile: (filePath: string) => void;
}) {
  const { t } = useTranslation('settings');
  const [copied, setCopied] = useState(false);
  const filePath = item.rawDiscoveredSkill?.skillMdPath || (item.kind === 'skill' ? item.endpointOrPath : undefined);
  const displayTarget = filePath || item.endpointOrPath;
  if (!displayTarget) return null;

  const handleCopySlash = (): void => {
    void copyTextToClipboard(`/${item.id}`).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="mbot-cap-detail-path">
      <code className="mbot-cap-detail-path__code" title={displayTarget}>{displayTarget}</code>
      <div className="mbot-cap-actions">
        {item.kind === 'skill' ? (
          <Button type="button" variant="ghost" size="xs" onClick={handleCopySlash}>
            {copied ? <Check size={12} /> : <Copy size={12} />}<span>{copied ? t('capabilities.dialogs.copiedBtn') : `/${item.id}`}</span>
          </Button>
        ) : null}
        {filePath && !filePath.startsWith('mbot-runtime://') ? (
          <Button type="button" variant="secondary" size="xs" onClick={() => onOpenFile(filePath)}>
            <ExternalLink size={12} /><span>{t('capabilities.dialogs.openSkillMdBtn')}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function InspectDialogBody({
  item,
  onOpenFile,
}: {
  readonly item: AbstractCapabilityItem;
  readonly onOpenFile: (filePath: string) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-cap-modal-form">
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.65, color: 'var(--text-secondary)' }}>{item.summary}</p>
      <InspectDialogPathRow item={item} onOpenFile={onOpenFile} />
      {item.usedByPartnerNames.length > 0 ? (
        <div className="mbot-cap-detail-partners">
          {item.usedByPartnerNames.map((name) => <Badge key={name} tone="neutral" size="xs">{name}</Badge>)}
        </div>
      ) : (
        <div className="mbot-cap-usage">
          <Users size={12} aria-hidden="true" />
          <span>{item.kind === 'runtime' ? t('capabilities.dialogs.runtimeAutoDesc') : t('capabilities.dialogs.skillDefaultDesc')}</span>
        </div>
      )}
    </div>
  );
}

export function RuntimeCapabilityDialog({
  item,
  importingKey,
  onClose,
  onImportDiscoveredSkill,
}: {
  readonly item: AbstractCapabilityItem | null;
  readonly importingKey?: string | null;
  readonly onClose: () => void;
  readonly onImportDiscoveredSkill?: (item: AbstractCapabilityItem) => void;
}) {
  const { t } = useTranslation('settings');
  const handleOpenFile = (filePath: string): void => { openFileViewer({ filePath }); onClose(); };
  return (
    <Dialog
      open={item !== null}
      onClose={onClose}
      title={item?.name ?? t('capabilities.dialogs.detailsFallbackTitle')}
      description={item ? `${formatCardSubtitle(item)} · ${item.metaTag}` : undefined}
      maxWidth="md"
      footer={
        <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
          {item?.canImport && onImportDiscoveredSkill ? (
            <Button type="button" variant="secondary" size="sm" loading={importingKey === item.key} onClick={() => onImportDiscoveredSkill(item)}>
              <Download size={13} /><span>{t('capabilities.card.importToMbotBtn')}</span>
            </Button>
          ) : null}
          <Button type="button" variant="primary" size="sm" onClick={onClose}>{t('capabilities.dialogs.closeBtn')}</Button>
        </div>
      }
    >
      {item ? <InspectDialogBody item={item} onOpenFile={handleOpenFile} /> : null}
    </Dialog>
  );
}
