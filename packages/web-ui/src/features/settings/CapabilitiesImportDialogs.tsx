/**
 * Purpose: Dual-pool target selectors and confirmation dialogs for importing discovered/local skills into Global or Bot Shared Pool.
 * Context: Used by CapabilitiesHubForms and CapabilitiesHubSection to allow selecting target pool ('global' | 'bot') and optional partnerId.
 * Exports/Usage: Export SkillPoolTargetFields, ImportDiscoveredSkillDialog, and ScanImportDialog.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../partners/partnerVisibility.ts, ./capabilitiesModel.ts.
 */
import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { Badge, Button, Dialog, SegmentedControl } from '../../components/ui/index.ts';
import type {
  ImportLocalCapabilitiesResult,
  RegisteredPartnerRecord,
  SkillPoolKind,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import type { AbstractCapabilityItem } from './capabilitiesModel.ts';

export const SKILL_POOL_OPTIONS: readonly { value: SkillPoolKind; label: string }[] = [
  { value: 'global', label: '全局 (Global)' },
  { value: 'bot', label: 'Bot 专用库 (bot-skills)' },
];

interface SkillPoolTargetProps {
  readonly pool: SkillPoolKind;
  readonly partnerId: string;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly disabled?: boolean;
  readonly onPoolChange: (pool: SkillPoolKind) => void;
  readonly onPartnerChange: (partnerId: string) => void;
}

function TargetPartnerSelect({ partnerId, partners, disabled, onPartnerChange }: Pick<SkillPoolTargetProps, 'partnerId' | 'partners' | 'disabled' | 'onPartnerChange'>) {
  const selectable = filterSelectablePartners(partners);
  return (
    <div className="mbot-cap-pool-field">
      <label className="mbot-cap-pool-label" htmlFor="mbot-cap-target-partner">绑定到指定 Bot（可选）</label>
      <select id="mbot-cap-target-partner" className="mbot-cap-select" aria-label="绑定到指定 Bot" value={partnerId} disabled={disabled} onChange={(e) => onPartnerChange(e.target.value)}>
        <option value="">暂不绑定（仅存入 Bot 专用库）</option>
        {selectable.map((p) => <option key={p.partnerId} value={p.partnerId}>{`${p.name || p.partnerId} (@${p.partnerId})`}</option>)}
      </select>
    </div>
  );
}

export function SkillPoolTargetFields({ pool, partnerId, partners, disabled, onPoolChange, onPartnerChange }: SkillPoolTargetProps) {
  return (
    <div className="mbot-cap-pool-fields">
      <div className="mbot-cap-pool-field">
        <span className="mbot-cap-pool-label">目标技能池</span>
        <SegmentedControl size="xs" ariaLabel="选择目标技能池" options={SKILL_POOL_OPTIONS} value={pool} onChange={(next) => { if (!disabled) onPoolChange(next); }} />
      </div>
      {pool === 'bot' ? <TargetPartnerSelect partnerId={partnerId} partners={partners} disabled={disabled} onPartnerChange={onPartnerChange} /> : null}
    </div>
  );
}

function useResettablePoolTarget(resetKey: unknown) {
  const [pool, setPool] = useState<SkillPoolKind>('global');
  const [partnerId, setPartnerId] = useState('');
  useEffect(() => {
    if (!resetKey) return;
    setPool('global');
    setPartnerId('');
  }, [resetKey]);
  const buildTarget = () => ({ pool, ...(pool === 'bot' && partnerId.trim() ? { partnerId: partnerId.trim() } : {}) });
  return { pool, setPool, partnerId, setPartnerId, buildTarget };
}

export function ImportDiscoveredSkillDialog({ target, partners, busy, onClose, onConfirm }: {
  readonly target: AbstractCapabilityItem | null;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (input: { item: AbstractCapabilityItem; pool: SkillPoolKind; partnerId?: string }) => void;
}) {
  const st = useResettablePoolTarget(target?.key);
  return (
    <Dialog
      open={target !== null}
      onClose={() => !busy && onClose()}
      title={target ? `导入技能「${target.name}」` : '导入技能'}
      description={target ? `/${target.id} · ${target.rawDiscoveredSkill?.sourceDir ?? target.endpointOrPath ?? ''}` : undefined}
      maxWidth="md"
      footer={target ? (
        <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" variant="cta" size="sm" loading={busy} data-testid="confirm-import-discovered-skill-btn" onClick={() => onConfirm({ item: target, ...st.buildTarget() })}>
            <Download size={13} /><span>确认导入</span>
          </Button>
        </div>
      ) : null}
    >
      {target ? (
        <div className="mbot-cap-modal-form" data-testid="import-discovered-skill-dialog">
          <p className="mbot-cap-pool-hint">全局池技能对通用对话可见；Bot 专用库技能仅保存在 <code>bot-skills/</code>，按伙伴授权后软链接挂载。</p>
          <SkillPoolTargetFields pool={st.pool} partnerId={st.partnerId} partners={partners} disabled={busy} onPoolChange={st.setPool} onPartnerChange={st.setPartnerId} />
        </div>
      ) : null}
    </Dialog>
  );
}

export function ScanImportDialog({ preview, partners, busy, onClose, onConfirm }: {
  readonly preview: ImportLocalCapabilitiesResult | null;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (input: { pool: SkillPoolKind; partnerId?: string }) => void;
}) {
  const st = useResettablePoolTarget(preview);
  const skillCount = preview?.scanned.skills.length ?? 0;
  const mcpCount = preview?.scanned.mcpServers.length ?? 0;

  return (
    <Dialog
      open={preview !== null}
      onClose={() => !busy && onClose()}
      title="扫描并导入本地能力"
      description={`检测到 ${skillCount} 个技能包、${mcpCount} 个 MCP 服务。`}
      maxWidth="md"
      footer={preview ? (
        <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" variant="cta" size="sm" loading={busy} data-testid="confirm-scan-import-btn" onClick={() => onConfirm(st.buildTarget())}>
            <Download size={13} /><span>开始导入</span>
          </Button>
        </div>
      ) : null}
    >
      {preview ? (
        <div className="mbot-cap-modal-form" data-testid="scan-import-dialog">
          {skillCount > 0 ? (
            <>
              <div className="mbot-cap-detail-partners">
                {preview.scanned.skills.map((s) => <Badge key={s.id} tone="outline" size="xs" mono>{s.id}</Badge>)}
              </div>
              <SkillPoolTargetFields pool={st.pool} partnerId={st.partnerId} partners={partners} disabled={busy} onPoolChange={st.setPool} onPartnerChange={st.setPartnerId} />
            </>
          ) : (
            <p className="mbot-cap-pool-hint">本次扫描仅包含 MCP 服务，将导入到工作区 MCP 配置。</p>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}
