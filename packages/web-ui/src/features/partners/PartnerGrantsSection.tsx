/**
 * Purpose: PartnerEditorDrawer section for skillGrants ({ enabled, pinned }) and delegatesTo partner allowlist.
 * Context: Reads workspace capabilities skills and partner roster from daemonStore while honoring readOnly mode.
 * Exports/Usage: Export PartnerGrantsSection from './PartnerGrantsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { Pin, Plus, ShieldCheck } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PartnerEditorDraft } from './partnerEditorModel.ts';
import { PartnerBotSkillImportDialog } from './PartnerBotSkillImportDialog.tsx';
import {
  buildSkillGrantTogglePatch,
  buildSkillPinTogglePatch,
  mergePartnerSkillPoolItems,
  type CapabilityToggleItem,
} from './partnerSettingsModel.ts';
import { filterSelectablePartners } from './partnerVisibility.ts';
import './partnerGrants.css';

interface PartnerGrantsSectionProps {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}

function toggleDelegatePartner(current: readonly string[], partnerId: string): string[] {
  return current.includes(partnerId)
    ? current.filter((id) => id !== partnerId)
    : [...current, partnerId];
}

function SkillGrantRow({
  skill,
  draft,
  readOnly,
  onPatch,
}: {
  skill: CapabilityToggleItem;
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const pinned = Boolean(skill.pinned);
  return (
    <div className="mbot-pedit-grant-row">
      <label className="mbot-pedit-grant-check">
        <input type="checkbox" checked={skill.enabled} disabled={readOnly} onChange={(e) => onPatch(buildSkillGrantTogglePatch(draft, skill.id, e.target.checked))} />
        <span className="mbot-pedit-grant-name">{skill.name}</span>
        <span className="mbot-pedit-grant-id">{skill.id}</span>
        {skill.pool ? (
          <Badge tone={skill.pool === 'bot' ? 'info' : 'outline'} size="xs">
            {skill.pool === 'bot' ? 'Bot 专用库' : '全局'}
          </Badge>
        ) : null}
      </label>
      <button
        type="button"
        disabled={readOnly || !skill.enabled}
        aria-pressed={pinned}
        aria-label={`置顶技能 ${skill.name}`}
        className={`mbot-pedit-pin-btn${pinned ? ' mbot-pedit-pin-btn--active' : ''}`}
        onClick={() => onPatch(buildSkillPinTogglePatch(draft, skill.id, !pinned))}
      >
        <Pin size={11} aria-hidden="true" /><span>{pinned ? '已置顶' : '置顶'}</span>
      </button>
    </div>
  );
}

function SkillGrantsField({
  skillRows,
  draft,
  readOnly,
  onOpenBotImport,
  onPatch,
}: {
  skillRows: readonly CapabilityToggleItem[];
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onOpenBotImport: () => void;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-field">
      <div className="mbot-pedit-label-row">
        <label className="mbot-pedit-label">Workspace &amp; Bot Skill Grants（勾选启用，可置顶注入）</label>
        {!readOnly ? (
          <Button type="button" variant="secondary" size="xs" data-testid="grants-add-bot-skill-btn" onClick={onOpenBotImport}>
            <Plus size={12} /><span>导入 / 新增 Bot 技能</span>
          </Button>
        ) : null}
      </div>
      {skillRows.length === 0 ? (
        <div className="mbot-pedit-hint">能力库暂无已注册 Skill，可点击右上角「导入 / 新增 Bot 技能」或在「伙伴与能力中心 → 能力库」中创建或导入。</div>
      ) : (
        <div className="mbot-pedit-grants-grid">
          {skillRows.map((skill) => (
            <SkillGrantRow key={skill.id} skill={skill} draft={draft} readOnly={readOnly} onPatch={onPatch} />
          ))}
        </div>
      )}
    </div>
  );
}

function DelegatePartnersField({
  peerPartners,
  delegatesTo,
  readOnly,
  onPatch,
}: {
  peerPartners: ReadonlyArray<{ partnerId: string; name: string }>;
  delegatesTo: readonly string[];
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-field">
      <label className="mbot-pedit-label">允许委派的伙伴白名单 (delegatesTo)</label>
      {peerPartners.length === 0 ? (
        <div className="mbot-pedit-hint">暂无其他可委派伙伴。</div>
      ) : (
        <div className="mbot-pedit-delegates-grid">
          {peerPartners.map((peer) => (
            <label key={peer.partnerId} className="mbot-pedit-delegate-chip">
              <input type="checkbox" checked={delegatesTo.includes(peer.partnerId)} disabled={readOnly} onChange={() => onPatch({ delegatesTo: toggleDelegatePartner(delegatesTo, peer.partnerId) })} />
              <span>{peer.name}</span>
              <span className="mbot-pedit-grant-id">@{peer.partnerId}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export function PartnerGrantsSection({ draft, readOnly, onPatch }: PartnerGrantsSectionProps) {
  const globalSkills = useDaemonStore((s) => s.capabilities.skills);
  const botSkills = useDaemonStore((s) => s.capabilities.botSkills);
  const partners = useDaemonStore((s) => s.partners);
  const [importOpen, setImportOpen] = useState(false);

  const totalSkillsCount = globalSkills.length + (botSkills?.length ?? 0);
  useEffect(() => {
    if (totalSkillsCount === 0) void daemonStore.loadCapabilities().catch(() => undefined);
  }, [totalSkillsCount]);

  const skillRows = useMemo(
    () => mergePartnerSkillPoolItems(globalSkills, botSkills, draft.skillGrants),
    [globalSkills, botSkills, draft.skillGrants],
  );

  const peerPartners = useMemo(
    () => filterSelectablePartners(partners).filter((p) => p.partnerId !== draft.id),
    [partners, draft.id],
  );

  return (
    <section className="mbot-pedit-section" aria-label="技能授权与委派白名单">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">
          <ShieldCheck size={13} aria-hidden="true" style={{ marginRight: 4, verticalAlign: '-2px' }} />
          技能授权 (skillGrants) 与委派白名单 (delegatesTo)
        </span>
        <Badge tone="outline" size="xs">
          {Object.values(draft.skillGrants).filter((g) => g.enabled).length} 技能 · {draft.delegatesTo.length} 委派
        </Badge>
      </div>
      <SkillGrantsField skillRows={skillRows} draft={draft} readOnly={readOnly} onOpenBotImport={() => setImportOpen(true)} onPatch={onPatch} />
      <DelegatePartnersField peerPartners={peerPartners} delegatesTo={draft.delegatesTo} readOnly={readOnly} onPatch={onPatch} />
      <PartnerBotSkillImportDialog
        open={importOpen}
        partnerId={draft.id}
        onClose={() => setImportOpen(false)}
        onBoundSkill={(skillId) => onPatch(buildSkillGrantTogglePatch(draft, skillId, true))}
      />
    </section>
  );
}
