/**
 * Purpose: PartnerEditorDrawer section for skillGrants ({ enabled, pinned }) and delegatesTo partner allowlist.
 * Context: Reads workspace capabilities skills and partner roster from daemonStore while honoring readOnly mode.
 * Exports/Usage: Export PartnerGrantsSection from './PartnerGrantsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useEffect, useMemo } from 'react';
import { Pin, ShieldCheck } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PartnerSkillGrant } from '../../types/index.ts';
import type { PartnerEditorDraft } from './partnerEditorModel.ts';
import { filterSelectablePartners } from './partnerVisibility.ts';
import './partnerGrants.css';

interface PartnerGrantsSectionProps {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}

function toggleSkillEnabled(
  current: Record<string, PartnerSkillGrant>,
  skillId: string,
  enabled: boolean,
): Record<string, PartnerSkillGrant> {
  const prev = current[skillId];
  return {
    ...current,
    [skillId]: { enabled, pinned: enabled ? Boolean(prev?.pinned) : false },
  };
}

function toggleSkillPinned(
  current: Record<string, PartnerSkillGrant>,
  skillId: string,
  pinned: boolean,
): Record<string, PartnerSkillGrant> {
  return {
    ...current,
    [skillId]: { enabled: true, pinned },
  };
}

function toggleDelegatePartner(current: readonly string[], partnerId: string): string[] {
  return current.includes(partnerId)
    ? current.filter((id) => id !== partnerId)
    : [...current, partnerId];
}

function SkillGrantsField({
  skillRows,
  skillGrants,
  readOnly,
  onPatch,
}: {
  skillRows: ReadonlyArray<{ id: string; name: string; description: string }>;
  skillGrants: Record<string, PartnerSkillGrant>;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-field">
      <label className="mbot-pedit-label">Workspace Skill Grants（勾选启用，可置顶注入）</label>
      {skillRows.length === 0 ? (
        <div className="mbot-pedit-hint">能力库暂无已注册 Skill，可在「伙伴与能力中心 → 能力库」中创建或导入。</div>
      ) : (
        <div className="mbot-pedit-grants-grid">
          {skillRows.map((skill) => {
            const grant = skillGrants[skill.id];
            const enabled = Boolean(grant?.enabled);
            const pinned = Boolean(grant?.pinned);
            return (
              <div key={skill.id} className="mbot-pedit-grant-row">
                <label className="mbot-pedit-grant-check">
                  <input type="checkbox" checked={enabled} disabled={readOnly} onChange={(e) => onPatch({ skillGrants: toggleSkillEnabled(skillGrants, skill.id, e.target.checked) })} />
                  <span className="mbot-pedit-grant-name">{skill.name}</span>
                  <span className="mbot-pedit-grant-id">{skill.id}</span>
                </label>
                <button
                  type="button"
                  disabled={readOnly || !enabled}
                  aria-pressed={pinned}
                  aria-label={`置顶技能 ${skill.name}`}
                  className={`mbot-pedit-pin-btn${pinned ? ' mbot-pedit-pin-btn--active' : ''}`}
                  onClick={() => onPatch({ skillGrants: toggleSkillPinned(skillGrants, skill.id, !pinned) })}
                >
                  <Pin size={11} aria-hidden="true" /><span>{pinned ? '已置顶' : '置顶'}</span>
                </button>
              </div>
            );
          })}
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
  const skills = useDaemonStore((s) => s.capabilities.skills);
  const partners = useDaemonStore((s) => s.partners);

  useEffect(() => {
    if (skills.length === 0) void daemonStore.loadCapabilities().catch(() => undefined);
  }, [skills.length]);

  const skillRows = useMemo(() => {
    const map = new Map<string, { id: string; name: string; description: string }>();
    for (const s of skills) map.set(s.id, { id: s.id, name: s.name, description: s.description });
    for (const key of Object.keys(draft.skillGrants)) {
      if (!map.has(key)) map.set(key, { id: key, name: key, description: '已挂载技能' });
    }
    return Array.from(map.values());
  }, [skills, draft.skillGrants]);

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
      <SkillGrantsField skillRows={skillRows} skillGrants={draft.skillGrants} readOnly={readOnly} onPatch={onPatch} />
      <DelegatePartnersField peerPartners={peerPartners} delegatesTo={draft.delegatesTo} readOnly={readOnly} onPatch={onPatch} />
    </section>
  );
}
