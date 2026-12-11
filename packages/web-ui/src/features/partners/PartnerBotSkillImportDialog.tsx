/**
 * Purpose: Modal dialog for importing or creating a skill directly into Bot Shared Pool (bot-skills) and binding it to the current partner.
 * Context: Launched from PartnerCapabilitiesSubpage and PartnerGrantsSection; avoids nested <form> tags so it works inside PartnerEditorDrawer.
 * Exports/Usage: Export PartnerBotSkillImportDialog and PartnerBotSkillImportDialogProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../composer/composerSkills.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { Download, Plus } from 'lucide-react';
import { Badge, Button, Dialog, Input, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { DiscoveredSkillSummary } from '../../types/index.ts';
import { formatSkillSourceBadge } from '../composer/composerSkills.ts';
import './partnerGrants.css';

export interface PartnerBotSkillImportDialogProps {
  readonly open: boolean;
  readonly partnerId: string;
  readonly onClose: () => void;
  readonly onBoundSkill: (skillId: string) => void;
}

type ImportDialogTab = 'discover' | 'create';

interface BotSkillCreateDraft {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
}

const EMPTY_BOT_SKILL_DRAFT: BotSkillCreateDraft = { skillId: '', name: '', description: '', content: '' };

function DiscoveredSkillImportList({
  items,
  busyId,
  onImport,
}: {
  readonly items: readonly DiscoveredSkillSummary[];
  readonly busyId: string | null;
  readonly onImport: (skill: DiscoveredSkillSummary) => void;
}) {
  if (items.length === 0) {
    return <div className="mbot-pedit-hint">暂未发现可导入的本地技能；可切换到「新建 Bot 技能」直接编写 SKILL.md。</div>;
  }
  return (
    <div className="mbot-bot-import-list">
      {items.map((skill) => (
        <div key={`${skill.source}:${skill.id}:${skill.sourceDir}`} className="mbot-cindy-cap-row">
          <div className="mbot-cindy-cap-row__info">
            <div className="mbot-cindy-cap-row__title">
              <span>{skill.name || skill.id}</span>
              <span className="mbot-cindy-cap-row__id">@{skill.id}</span>
              <Badge tone={skill.source === 'bot-pool' ? 'info' : 'outline'} size="xs">
                {formatSkillSourceBadge(skill.source)}
              </Badge>
            </div>
            <div className="mbot-cindy-cap-row__desc">{skill.description || skill.sourceDir}</div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            loading={busyId === skill.id}
            disabled={busyId !== null}
            onClick={() => onImport(skill)}
          >
            <Download size={12} /><span>导入并绑定</span>
          </Button>
        </div>
      ))}
    </div>
  );
}

function CreateBotSkillFields({
  form,
  disabled,
  onChange,
}: {
  readonly form: BotSkillCreateDraft;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<BotSkillCreateDraft>) => void;
}) {
  return (
    <div className="mbot-bot-import-fields">
      <div className="mbot-bot-import-row">
        <Input size="sm" placeholder="Skill ID (如 ego-browser)" aria-label="Bot 技能 ID" value={form.skillId} disabled={disabled} onChange={(e) => onChange({ skillId: e.target.value })} />
        <Input size="sm" placeholder="显示名称" aria-label="Bot 技能名称" value={form.name} disabled={disabled} onChange={(e) => onChange({ name: e.target.value })} />
      </div>
      <Input size="sm" placeholder="一句话职责描述" aria-label="Bot 技能描述" value={form.description} disabled={disabled} onChange={(e) => onChange({ description: e.target.value })} />
      <Textarea rows={5} placeholder="SKILL.md 指令与脚本文档正文（可选）" aria-label="Bot 技能正文" value={form.content} disabled={disabled} onChange={(e) => onChange({ content: e.target.value })} />
    </div>
  );
}

async function runImportDiscoveredToBotPool(
  skill: DiscoveredSkillSummary,
  partnerId: string,
  setBusyId: (id: string | null) => void,
  setError: (err: string | null) => void,
  onSuccess: (skillId: string) => void,
): Promise<void> {
  setBusyId(skill.id);
  setError(null);
  try {
    await daemonStore.importDiscoveredSkill({
      id: skill.id,
      sourceDir: skill.sourceDir,
      pool: 'bot',
      ...(partnerId ? { partnerId } : {}),
    });
    onSuccess(skill.id);
  } catch (err) {
    setError(err instanceof Error ? err.message : '导入 Bot 专用技能失败。');
  } finally {
    setBusyId(null);
  }
}

async function runCreateBotPoolSkill(
  form: BotSkillCreateDraft,
  partnerId: string,
  setSaving: (v: boolean) => void,
  setError: (err: string | null) => void,
  onSuccess: (skillId: string) => void,
): Promise<void> {
  const id = form.skillId.trim();
  if (!id) { setError('请填写 Skill ID。'); return; }
  setSaving(true);
  setError(null);
  try {
    await daemonStore.saveCapabilitySkill('create', {
      id,
      name: form.name.trim() || id,
      description: form.description.trim(),
      ...(form.content.trim() ? { content: form.content } : {}),
      pool: 'bot',
      ...(partnerId ? { partnerId } : {}),
    });
    onSuccess(id);
  } catch (err) {
    setError(err instanceof Error ? err.message : '创建 Bot 专用技能失败。');
  } finally {
    setSaving(false);
  }
}

function usePartnerBotSkillImportController(props: PartnerBotSkillImportDialogProps) {
  const discoveredSkills = useDaemonStore((s) => s.discoveredSkills);
  const [tab, setTab] = useState<ImportDialogTab>('discover');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<BotSkillCreateDraft>(EMPTY_BOT_SKILL_DRAFT);
  const cleanPartnerId = props.partnerId.trim();

  useEffect(() => {
    if (!props.open) return;
    setError(null);
    void daemonStore.loadDiscoveredSkills(cleanPartnerId ? { partnerId: cleanPartnerId } : undefined).catch(() => undefined);
  }, [props.open, cleanPartnerId]);

  const filteredDiscovered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return discoveredSkills.filter((s) => !q || `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(q));
  }, [discoveredSkills, query]);

  const finishBound = (skillId: string, resetForm = false): void => {
    props.onBoundSkill(skillId);
    if (resetForm) setForm(EMPTY_BOT_SKILL_DRAFT);
    props.onClose();
  };

  return {
    tab, setTab, query, setQuery, busyId, saving, error, form, setForm, cleanPartnerId, filteredDiscovered,
    importDiscovered: (s: DiscoveredSkillSummary) =>
      void runImportDiscoveredToBotPool(s, cleanPartnerId, setBusyId, setError, (id) => finishBound(id)),
    createSkill: () =>
      void runCreateBotPoolSkill(form, cleanPartnerId, setSaving, setError, (id) => finishBound(id, true)),
  };
}

export function PartnerBotSkillImportDialog(props: PartnerBotSkillImportDialogProps) {
  const ctl = usePartnerBotSkillImportController(props);
  const busy = ctl.saving || ctl.busyId !== null;
  const targetLabel = ctl.cleanPartnerId
    ? `Bot 专用库 (bot-skills) → 自动绑定 @${ctl.cleanPartnerId}`
    : 'Bot 专用库 (bot-skills)';

  return (
    <Dialog
      open={props.open}
      onClose={() => !busy && props.onClose()}
      title="导入 / 新增 Bot 专用技能"
      description={`目标池：${targetLabel}`}
      maxWidth="md"
      footer={
        <div className="mbot-bot-import-footer">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={props.onClose}>关闭</Button>
          {ctl.tab === 'create' ? (
            <Button type="button" variant="cta" size="sm" loading={ctl.saving} onClick={ctl.createSkill}>
              <Plus size={13} /><span>存入 Bot 专用库并绑定</span>
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="mbot-bot-import-body" data-testid="partner-bot-skill-import-dialog">
        <div className="mbot-bot-import-meta">
          <Badge tone="info" size="xs">Bot 专用库</Badge>
          <span className="mbot-pedit-hint">物理文件存入 bot-skills/，启用后自动软链接至当前伙伴目录。</span>
        </div>
        <SegmentedControl
          size="xs"
          ariaLabel="Bot 技能导入方式"
          options={[{ value: 'discover', label: '从发现列表导入' }, { value: 'create', label: '新建 Bot 技能' }]}
          value={ctl.tab}
          onChange={ctl.setTab}
        />
        {ctl.error ? <div className="mbot-pedit-error" role="alert">{ctl.error}</div> : null}
        {ctl.tab === 'discover' ? (
          <>
            <Input size="sm" value={ctl.query} placeholder="筛选已发现技能…" aria-label="筛选已发现技能" onChange={(e) => ctl.setQuery(e.target.value)} />
            <DiscoveredSkillImportList items={ctl.filteredDiscovered} busyId={ctl.busyId} onImport={ctl.importDiscovered} />
          </>
        ) : (
          <CreateBotSkillFields form={ctl.form} disabled={busy} onChange={(patch) => ctl.setForm((prev) => ({ ...prev, ...patch }))} />
        )}
      </div>
    </Dialog>
  );
}
