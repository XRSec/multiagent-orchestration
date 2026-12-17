/**
 * Purpose: Advanced configuration sub-page ('高级配置') for partner directory copy, delegatesTo allowlist, Epoch SHA-256, and delete/clone.
 * Context: Rendered inside PartnerSettingsPanel when activePage is 'advanced'.
 * Exports/Usage: Export PartnerAdvancedSubpage from './PartnerAdvancedSubpage.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, CopyPlus, FolderCog, Trash2 } from 'lucide-react';
import { Badge, Button, Switch } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import type { PartnerDetailRecord } from '../../types/index.ts';
import { isCustomDeletablePartner, type PartnerEditorDraft } from './partnerEditorModel.ts';
import { filterSelectablePartners } from './partnerVisibility.ts';

function CopyValueButton({ value, label }: { readonly value: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (): Promise<void> => {
    if (!value) return;
    const ok = await copyTextToClipboard(value);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Button type="button" variant="ghost" size="xs" iconOnly aria-label={label} onClick={() => void handleCopy()}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </Button>
  );
}

function PartnerMetadataCard({ detail, sourcePath }: { readonly detail: PartnerDetailRecord | null; readonly sourcePath: string }) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">
          <FolderCog size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />
          {t('advanced.metadataTitle')}
        </span>
        {detail ? <Badge tone="outline" size="xs" mono>{detail.sourceOrigin}</Badge> : null}
      </div>
      <div className="mbot-pedit-kv">
        <span className="mbot-pedit-label">{t('advanced.dirPath')}</span>
        <div className="mbot-pedit-section__btns">
          <code className="mbot-pedit-kv__code">{sourcePath}</code>
          <CopyValueButton value={sourcePath} label={t('advanced.copyDirPathAria')} />
        </div>
      </div>
      <div className="mbot-pedit-kv">
        <span className="mbot-pedit-label">Epoch SHA-256</span>
        <div className="mbot-pedit-section__btns">
          <code className="mbot-pedit-kv__code">{detail?.runtimeEpochSha256 || '—'}</code>
          {detail?.runtimeEpochSha256 ? <CopyValueButton value={detail.runtimeEpochSha256} label={t('advanced.copyEpochAria')} /> : null}
        </div>
      </div>
    </div>
  );
}

function PartnerDelegatesCard({ partnerId, delegatesTo, readOnly, onChange }: {
  readonly partnerId: string;
  readonly delegatesTo: readonly string[];
  readonly readOnly: boolean;
  readonly onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation('partners');
  const partners = useDaemonStore((s) => s.partners);
  const peers = useMemo(() => filterSelectablePartners(partners).filter((p) => p.partnerId !== partnerId), [partners, partnerId]);

  const toggleDelegate = (id: string, enabled: boolean): void => {
    if (!readOnly) onChange(enabled ? Array.from(new Set([...delegatesTo, id])) : delegatesTo.filter((x) => x !== id));
  };

  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">{t('advanced.delegatesTitle')}</span>
        <Badge tone="outline" size="xs" mono>{delegatesTo.length}</Badge>
      </div>
      {peers.length === 0 ? <div className="mbot-pedit-hint">{t('advanced.delegatesEmpty')}</div> : (
        <div className="mbot-cindy-cap-list">
          {peers.map((peer) => (
            <div key={peer.partnerId} className="mbot-cindy-cap-row">
              <div className="mbot-cindy-cap-row__info">
                <div className="mbot-cindy-cap-row__title"><span title={peer.partnerId}>{peer.name.trim() || peer.partnerId}</span></div>
                <div className="mbot-cindy-cap-row__desc">{peer.description || t('advanced.delegatesDescFallback')}</div>
              </div>
              <Switch checked={delegatesTo.includes(peer.partnerId)} disabled={readOnly} ariaLabel={t('advanced.allowDelegateAria', { name: peer.name })} onCheckedChange={(v) => toggleDelegate(peer.partnerId, v)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PartnerAdvancedSubpage({ detail, draft, readOnly, onPatch, onClone, onRequestDelete }: {
  readonly detail: PartnerDetailRecord | null;
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
  readonly onClone: () => void;
  readonly onRequestDelete: () => void;
}) {
  const { t } = useTranslation('partners');
  const canDelete = !detail?.manifest.guideOnly && isCustomDeletablePartner(detail);
  const sourcePath = detail?.sourceDir || `.mbot/partners/${draft.id}`;

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-advanced">
      <PartnerMetadataCard detail={detail} sourcePath={sourcePath} />
      <PartnerDelegatesCard partnerId={draft.id} delegatesTo={draft.delegatesTo} readOnly={readOnly} onChange={(delegatesTo) => onPatch({ delegatesTo })} />
      <div className="mbot-pedit-section">
        <div className="mbot-pedit-section__head"><span className="mbot-pedit-section__title">{t('advanced.lifecycleTitle')}</span></div>
        <div className="mbot-pedit-section__btns">
          <Button type="button" variant="secondary" size="sm" onClick={onClone}><CopyPlus size={13} /><span>{t('advanced.cloneAsTemplate')}</span></Button>
          {canDelete ? <Button type="button" variant="danger" size="sm" onClick={onRequestDelete}><Trash2 size={13} /><span>{t('advanced.deletePartner')}</span></Button> : null}
        </div>
      </div>
    </div>
  );
}
