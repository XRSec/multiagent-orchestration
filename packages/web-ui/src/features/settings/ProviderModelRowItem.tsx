/**
 * Purpose: Shared model row component for Custom & AGY API provider detail panes with beautified display names, free badge, and inline rename.
 * Context: Replaces duplicate ProviderModelRow and AgyApiModelRow implementations while keeping raw model.id immutable.
 * Exports/Usage: Export ProviderModelRowItem and ProviderModelRowItemProps from './ProviderModelRowItem.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./modelDisplayName.ts.
 */
import { useState } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Switch } from '../../components/ui/index.ts';
import type { ClaudeProviderModelEntry } from '../../types/index.ts';
import { resolveModelDisplayInfo, type ParsedModelDisplayInfo } from './modelDisplayName.ts';

export interface ProviderModelRowItemProps {
  readonly model: ClaudeProviderModelEntry;
  readonly busy?: boolean;
  readonly onToggle: (modelId: string, enabled: boolean) => void;
  readonly onRename: (modelId: string, nextDisplayName: string) => void;
  readonly onDelete?: (modelId: string) => void;
}

interface EditBarProps {
  readonly modelId: string;
  readonly draft: string;
  readonly busy: boolean;
  readonly onChangeDraft: (next: string) => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

function ProviderModelRowEditBar(p: EditBarProps) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-model-row__edit">
      <input
        type="text"
        className="mbot-cp-model-row__rename-input"
        value={p.draft}
        disabled={p.busy}
        autoFocus
        aria-label={t('modelRow.customDisplayNameAria')}
        data-testid={`provider-model-rename-input-${p.modelId}`}
        placeholder={t('modelRow.autoBeautifyPlaceholder')}
        onChange={(e) => p.onChangeDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); p.onConfirm(); }
          else if (e.key === 'Escape') { e.preventDefault(); p.onCancel(); }
        }}
      />
      <button type="button" className="mbot-cp-model-row__edit-btn mbot-cp-model-row__edit-btn--ok" disabled={p.busy} aria-label={t('modelRow.confirmDisplayNameAria')} title={t('common.actions.save')} onClick={p.onConfirm}>
        <Check size={13} />
      </button>
      <button type="button" className="mbot-cp-model-row__edit-btn" disabled={p.busy} aria-label={t('modelRow.cancelRenameAria')} title={t('common.actions.cancel')} onClick={p.onCancel}>
        <X size={13} />
      </button>
    </div>
  );
}

interface DisplayRowProps {
  readonly model: ClaudeProviderModelEntry;
  readonly displayInfo: ParsedModelDisplayInfo;
  readonly busy: boolean;
  readonly onStartEdit: () => void;
  readonly onToggle: (modelId: string, enabled: boolean) => void;
  readonly onDelete?: (modelId: string) => void;
}

function ProviderModelRowDisplay({ model, displayInfo, busy, onStartEdit, onToggle, onDelete }: DisplayRowProps) {
  const { t } = useTranslation('providers');
  return (
    <>
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{displayInfo.displayName}</span>
        {displayInfo.displayName !== model.id ? <code className="mbot-cp-model-row__id">{model.id}</code> : null}
        {displayInfo.isFree ? <Badge tone="ok" size="xs">{t('modelRow.freeBadge')}</Badge> : null}
        {model.source ? <Badge tone="outline" size="xs" mono>{model.source}</Badge> : null}
      </div>
      <div className="mbot-agy-api-model-actions">
        <button
          type="button"
          className="mbot-cp-model-row__rename-btn"
          disabled={busy}
          aria-label={t('modelRow.customModelDisplayName')}
          title={t('modelRow.customModelDisplayName')}
          data-testid={`provider-model-rename-btn-${model.id}`}
          onClick={onStartEdit}
        >
          <Pencil size={12} />
        </button>
        <Switch checked={model.enabled} disabled={busy} ariaLabel={t('common.models.enableModelAria', { id: model.id })} onCheckedChange={(checked) => onToggle(model.id, checked)} />
        {onDelete ? (
          <button type="button" className="mbot-agy-api-model-del" disabled={busy} aria-label={t('common.models.deleteModelAria', { id: model.id })} onClick={() => onDelete(model.id)}>
            <Trash2 size={13} />
          </button>
        ) : null}
      </div>
    </>
  );
}

export function ProviderModelRowItem({ model, busy = false, onToggle, onRename, onDelete }: ProviderModelRowItemProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const displayInfo = resolveModelDisplayInfo({
    id: model.id,
    displayName: model.displayName,
    nameExplicit: model.nameExplicit,
  });

  const handleStartEdit = () => {
    setDraft(model.nameExplicit ? (model.displayName ?? '') : displayInfo.displayName);
    setEditing(true);
  };

  const handleConfirm = () => {
    onRename(model.id, draft.trim());
    setEditing(false);
  };

  return (
    <div className={`mbot-cp-model-row${model.enabled ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      {editing ? (
        <ProviderModelRowEditBar modelId={model.id} draft={draft} busy={busy} onChangeDraft={setDraft} onConfirm={handleConfirm} onCancel={() => setEditing(false)} />
      ) : (
        <ProviderModelRowDisplay model={model} displayInfo={displayInfo} busy={busy} onStartEdit={handleStartEdit} onToggle={onToggle} onDelete={onDelete} />
      )}
    </div>
  );
}
