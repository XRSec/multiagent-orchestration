/**
 * Purpose: Clean modal Dialog for creating a new Partner or cloning a read-only built-in Partner.
 * Context: Invoked from PartnerRosterRail "+ 新建伙伴" or PartnerAdvancedSubpage "以此为模板新建伙伴".
 * Exports/Usage: Export CreatePartnerDialog and CreatePartnerDialogProps from './CreatePartnerDialog.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import { Button, Dialog, Input, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PartnerDetailRecord } from '../../types/index.ts';
import { UnifiedModelSelector } from '../model-selector/index.ts';
import {
  clonePartnerDraft,
  createBlankPartnerDraft,
  draftToUpsertPartnerInput,
  slugifyPartnerId,
  validatePartnerDraft,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';

export interface CreatePartnerDialogProps {
  readonly open: boolean;
  readonly cloneSource: PartnerDetailRecord | null;
  readonly onClose: () => void;
  readonly onCreated: (partnerId: string) => void;
}

function CreatePartnerFormBody({ draft, error, onPatch, onSubmit }: {
  readonly draft: PartnerEditorDraft;
  readonly error: string | null;
  readonly onPatch: (next: Partial<PartnerEditorDraft>) => void;
  readonly onSubmit: (e: FormEvent) => void;
}) {
  const autoSlug = slugifyPartnerId(draft.name);
  return (
    <form id="mbot-create-partner-form" className="mbot-pedit-form" onSubmit={onSubmit}>
      {error ? <div className="mbot-pedit-error" role="alert">{error}</div> : null}
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">显示名称 *</label>
          <Input size="sm" value={draft.name} placeholder="例如 代码评审官" aria-label="新建伙伴名称" onChange={(e) => onPatch({ name: e.target.value })} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">伙伴 ID (slug)</label>
          <Input size="sm" value={draft.id} placeholder={autoSlug ? `自动生成: ${autoSlug}` : '例如 code-reviewer'} aria-label="新建伙伴 ID" onChange={(e) => onPatch({ id: e.target.value })} />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">职责简介</label>
        <Input size="sm" value={draft.description} placeholder="一句话说明核心职责…" aria-label="新建伙伴简介" onChange={(e) => onPatch({ description: e.target.value })} />
      </div>
      <div className="mbot-pedit-field">
        <div className="mbot-pedit-section__head">
          <label className="mbot-pedit-label">初始模型 / 智能路由</label>
          <UnifiedModelSelector
            engine={draft.defaultHarness}
            engineFilter="all"
            modelId={draft.defaultModel.trim() || null}
            effortLevel={draft.defaultEffort}
            ultracode={draft.ultracode}
            inheritTriggerLabel="跟随会话模型"
            inheritOptionLabel="不绑定固定模型（跟随会话选择）"
            placement="bottom"
            onChange={(next) => onPatch({ defaultHarness: next.engine, explicitHarness: true, defaultModel: next.modelId ?? '', defaultEffort: next.effortLevel, ultracode: next.ultracode })}
          />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">初始性格指令 (SOUL.md)</label>
        <Textarea rows={4} value={draft.soulMarkdown} aria-label="新建伙伴 SOUL.md" onChange={(e) => onPatch({ soulMarkdown: e.target.value })} />
      </div>
    </form>
  );
}

export function CreatePartnerDialog({ open, cloneSource, onClose, onCreated }: CreatePartnerDialogProps) {
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const defaultPerm = useDaemonStore((s) => s.settings.defaultPartnerPermissionMode);
  const [draft, setDraft] = useState<PartnerEditorDraft>(() => createBlankPartnerDraft(defaultHarness, defaultPerm));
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
    setSaving(true);
    setError(null);
    try {
      const created = await daemonStore.savePartner('create', draftToUpsertPartnerInput(draft, 'create'));
      onCreated(created.manifest.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建伙伴失败。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => !saving && onClose()}
      maxWidth="md"
      title={cloneSource ? `克隆新建伙伴 · ${cloneSource.manifest.name}` : '新建伙伴'}
      description="创建专属 MBot 智能体伙伴，创建后可在右侧菜单继续微调性格、模型与能力授权。"
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" form="mbot-create-partner-form" variant="cta" size="sm" loading={saving}><Plus size={14} /><span>创建伙伴</span></Button>
        </>
      }
    >
      <CreatePartnerFormBody draft={draft} error={error} onPatch={(n) => { setError(null); setDraft((p) => ({ ...p, ...n })); }} onSubmit={(e) => void handleSubmit(e)} />
    </Dialog>
  );
}
