/**
 * Purpose: Modular header, unified AbstractCapabilityCard, and Dialog modal editors for the abstracted Capabilities Hub.
 * Context: Used by CapabilitiesHubSection.tsx; keeps every function <= 50 lines and avoids raw filesystem jargon in primary copy.
 * Exports/Usage: Export SkillFormState, McpFormState, CapabilityFeedback, CapabilitiesHeader, AbstractCapabilityCard, SkillEditorDialog, McpEditorDialog, RuntimeCapabilityDialog.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./capabilitiesModel.ts.
 */
import type { FormEvent } from 'react';
import {
  Cpu,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  ScanSearch,
  Server,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { Badge, Button, Dialog, Input, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import type { AbstractCapabilityItem, CapabilityKind } from './capabilitiesModel.ts';

export interface SkillFormState {
  mode: 'create' | 'edit';
  id: string;
  name: string;
  description: string;
  content: string;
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

const KIND_META: Record<CapabilityKind, { label: string; tone: 'accent' | 'info' | 'neutral' }> = {
  skill: { label: '技能包 Skill', tone: 'accent' },
  mcp: { label: '外部工具 MCP', tone: 'info' },
  runtime: { label: '受管引擎 Runtime', tone: 'neutral' },
};

function KindIcon({ kind }: { readonly kind: CapabilityKind }) {
  if (kind === 'skill') return <Sparkles size={14} aria-hidden="true" />;
  if (kind === 'mcp') return <Server size={14} aria-hidden="true" />;
  return <Cpu size={14} aria-hidden="true" />;
}

export function CapabilitiesHeader({
  loading,
  importing,
  onRefresh,
  onScanImport,
  onNewSkill,
  onNewMcp,
}: {
  readonly loading: boolean;
  readonly importing: boolean;
  readonly onRefresh: () => void;
  readonly onScanImport: () => void;
  readonly onNewSkill: () => void;
  readonly onNewMcp: () => void;
}) {
  return (
    <header className="mbot-cap-header">
      <div>
        <h2 className="mbot-cap-header__title">工作区能力库</h2>
        <p className="mbot-cap-header__sub">统一管理可复用技能包、外部工具协议 (MCP) 与内置受管运行时，并在伙伴设置中按需授权。</p>
      </div>
      <div className="mbot-cap-actions">
        <Button variant="secondary" size="sm" loading={loading} onClick={onRefresh}><RefreshCw size={13} /><span>刷新</span></Button>
        <Button variant="secondary" size="sm" loading={importing} onClick={onScanImport}><ScanSearch size={13} /><span>扫描导入本地能力</span></Button>
        <Button variant="cta" size="sm" onClick={onNewSkill}><Plus size={13} /><span>新建 Skill</span></Button>
        <Button variant="secondary" size="sm" onClick={onNewMcp}><Server size={13} /><span>新建 MCP</span></Button>
      </div>
    </header>
  );
}

export function AbstractCapabilityCard({
  item,
  onInspect,
  onEdit,
  onDelete,
}: {
  readonly item: AbstractCapabilityItem;
  readonly onInspect: (item: AbstractCapabilityItem) => void;
  readonly onEdit: (item: AbstractCapabilityItem) => void;
  readonly onDelete: (item: AbstractCapabilityItem) => void;
}) {
  const kindMeta = KIND_META[item.kind];
  const partnerNames = item.usedByPartnerNames.join('、');
  const usageLabel = item.usedByPartnerIds.length > 0 ? `被 ${item.usedByPartnerIds.length} 位伙伴使用` : '尚未分配给伙伴';

  return (
    <article className="mbot-cap-card" data-testid={`capability-card-${item.kind}-${item.id}`}>
      <div className="mbot-cap-card__head">
        <div className="mbot-cap-card__title-wrap">
          <span className="mbot-cap-card__icon"><KindIcon kind={item.kind} /></span>
          <div>
            <div className="mbot-cap-card__name">{item.name}</div>
            <div className="mbot-cap-card__meta">@{item.id} · {item.metaTag}</div>
          </div>
        </div>
        <Badge tone={kindMeta.tone} size="xs">{kindMeta.label}</Badge>
      </div>
      <div className="mbot-cap-card__desc">{item.summary || '暂无能力描述'}</div>
      <div className="mbot-cap-card__foot">
        <span className="mbot-cap-usage" title={partnerNames || '暂无伙伴引用此能力'}>
          <Users size={11} aria-hidden="true" />
          <span>{usageLabel}</span>
        </span>
        {item.readOnly ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => onInspect(item)}>
            <Info size={12} /><span>查看说明</span>
          </Button>
        ) : (
          <div className="mbot-cap-actions">
            <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(item)}><Pencil size={12} /><span>配置</span></Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => onDelete(item)} aria-label={`移除能力 ${item.name}`}><Trash2 size={12} /><span>移除</span></Button>
          </div>
        )}
      </div>
    </article>
  );
}

export function SkillEditorDialog({
  form,
  saving,
  onChange,
  onClose,
  onSubmit,
}: {
  readonly form: SkillFormState | null;
  readonly saving: boolean;
  readonly onChange: (next: SkillFormState) => void;
  readonly onClose: () => void;
  readonly onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog
      open={form !== null}
      onClose={() => !saving && onClose()}
      title={form?.mode === 'edit' ? `配置技能包「${form.name || form.id}」` : '新建技能包 (Skill)'}
      description="技能包可在伙伴设置「能力」页中按需开关并置顶。"
      maxWidth="md"
      footer={
        form ? (
          <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>取消</Button>
            <Button type="submit" form="mbot-cap-skill-form" variant="cta" size="sm" loading={saving}>
              {form.mode === 'create' ? '创建 Skill' : '保存更改'}
            </Button>
          </div>
        ) : null
      }
    >
      {form ? (
        <form id="mbot-cap-skill-form" className="mbot-cap-modal-form" onSubmit={onSubmit}>
          <div className="mbot-cap-form__row">
            <Input size="sm" placeholder="Skill ID (如 code-audit)" aria-label="Skill ID" value={form.id} disabled={form.mode === 'edit'} onChange={(e) => onChange({ ...form, id: e.target.value })} />
            <Input size="sm" placeholder="显示名称" aria-label="Skill 名称" value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })} />
          </div>
          <Input size="sm" placeholder="一句话职责描述" aria-label="Skill 描述" value={form.description} onChange={(e) => onChange({ ...form, description: e.target.value })} />
          <Textarea rows={6} placeholder="SKILL.md 指令与流程正文（可选）" aria-label="Skill 正文" value={form.content} onChange={(e) => onChange({ ...form, content: e.target.value })} />
        </form>
      ) : null}
    </Dialog>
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
  return (
    <Dialog
      open={form !== null}
      onClose={() => !saving && onClose()}
      title={form?.mode === 'edit' ? `配置外部工具「${form.name}」` : '添加外部工具 (MCP)'}
      description="支持 stdio 本地进程与 HTTP/SSE 远程端点。"
      maxWidth="md"
      footer={
        form ? (
          <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>取消</Button>
            <Button type="submit" form="mbot-cap-mcp-form" variant="cta" size="sm" loading={saving}>
              {form.mode === 'create' ? '添加 MCP' : '保存更改'}
            </Button>
          </div>
        ) : null
      }
    >
      {form ? (
        <form id="mbot-cap-mcp-form" className="mbot-cap-modal-form" onSubmit={onSubmit}>
          <div className="mbot-cap-form__row">
            <Input size="sm" placeholder="MCP 服务名称 (如 context7)" aria-label="MCP 服务名称" value={form.name} disabled={form.mode === 'edit'} onChange={(e) => onChange({ ...form, name: e.target.value })} />
            <SegmentedControl size="xs" ariaLabel="MCP 传输协议" options={[{ value: 'stdio', label: 'stdio' }, { value: 'http', label: 'http' }]} value={form.transport} onChange={(transport) => onChange({ ...form, transport })} />
          </div>
          {form.transport === 'http' ? (
            <Input size="sm" placeholder="HTTP / SSE Endpoint URL" aria-label="MCP HTTP URL" value={form.url} onChange={(e) => onChange({ ...form, url: e.target.value })} />
          ) : (
            <div className="mbot-cap-form__row">
              <Input size="sm" placeholder="命令 (如 npx)" aria-label="MCP 启动命令" value={form.command} onChange={(e) => onChange({ ...form, command: e.target.value })} />
              <Input size="sm" placeholder="参数 (空格分隔)" aria-label="MCP 启动参数" value={form.argsText} onChange={(e) => onChange({ ...form, argsText: e.target.value })} />
            </div>
          )}
        </form>
      ) : null}
    </Dialog>
  );
}

export function RuntimeCapabilityDialog({ item, onClose }: {
  readonly item: AbstractCapabilityItem | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={item !== null}
      onClose={onClose}
      title={item?.name ?? '受管运行时能力'}
      description={item ? `@${item.id} · ${item.metaTag}` : undefined}
      maxWidth="sm"
      footer={<Button type="button" variant="primary" size="sm" onClick={onClose}>关闭</Button>}
    >
      {item ? (
        <div className="mbot-cap-modal-form">
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>{item.summary}</p>
          <div className="mbot-cap-usage">
            <Users size={12} aria-hidden="true" />
            <span>
              {item.usedByPartnerNames.length > 0
                ? `当前关联伙伴：${item.usedByPartnerNames.join('、')}`
                : '当前为工作台基础受管能力，按会话需要自动介入。'}
            </span>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
