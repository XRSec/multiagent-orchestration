/**
 * Purpose: Modular header, elevated AbstractCapabilityCard, and Dialog modal editors/inspector for the Capabilities Hub.
 * Context: Used by CapabilitiesHubSection.tsx; keeps every function <= 50 lines and CC <= 10 with clean Cindy-style hierarchy.
 * Exports/Usage: Export SkillFormState, McpFormState, CapabilityFeedback, CapabilitiesHeader, AbstractCapabilityCard, SkillEditorDialog, McpEditorDialog, RuntimeCapabilityDialog.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../file-viewer/index.ts, ./capabilitiesModel.ts.
 */
import { useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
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
import { Badge, Button, Dialog, Input, SegmentedControl, Textarea, Tooltip, type BadgeTone } from '../../components/ui/index.ts';
import type { DiscoveredSkillSource, RegisteredPartnerRecord, SkillPoolKind, SkillUpdateStatus } from '../../types/index.ts';
import { openFileViewer } from '../file-viewer/index.ts';
import { copyTextToClipboard } from '../sidebar/conversationRowActions.ts';
import { SkillPoolTargetFields } from './CapabilitiesImportDialogs.tsx';
import type { AbstractCapabilityItem, CapabilityKind } from './capabilitiesModel.ts';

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

const SKILL_SOURCE_TONE: Record<DiscoveredSkillSource, BadgeTone> = {
  'gemini-native': 'thinking',
  workspace: 'info',
  mbot: 'ok',
  'bot-pool': 'info',
  partner: 'neutral',
};

function KindIcon({ kind }: { readonly kind: CapabilityKind }) {
  if (kind === 'skill') return <Sparkles size={15} aria-hidden="true" />;
  if (kind === 'mcp') return <Server size={15} aria-hidden="true" />;
  return <Cpu size={15} aria-hidden="true" />;
}

function formatCardSubtitle(item: AbstractCapabilityItem): string {
  if (item.kind === 'skill') return `/${item.id}`;
  if (item.kind === 'mcp') return item.endpointOrPath || item.metaTag;
  return `@${item.id}`;
}

export function CapabilitiesHeader({
  loading,
  importing,
  checkingUpdates,
  onRefresh,
  onCheckSkillUpdates,
  onScanImport,
  onNewSkill,
  onNewMcp,
}: {
  readonly loading: boolean;
  readonly importing: boolean;
  readonly checkingUpdates?: boolean;
  readonly onRefresh: () => void;
  readonly onCheckSkillUpdates?: () => void;
  readonly onScanImport: () => void;
  readonly onNewSkill: () => void;
  readonly onNewMcp: () => void;
}) {
  return (
    <header className="mbot-cap-header">
      <div className="mbot-cap-header__title-wrap">
        <h2 className="mbot-cap-header__title">工作区能力库</h2>
        <p className="mbot-cap-header__sub">统一管理技能包 (Skills)、外部工具协议 (MCP) 与受管运行时，可在输入框用 / 随叫随用或按伙伴授权。</p>
      </div>
      <div className="mbot-cap-actions">
        <Tooltip content="重新扫描本地与工作区能力">
          <Button variant="ghost" size="sm" iconOnly loading={loading} aria-label="刷新能力库" onClick={onRefresh}>
            {!loading ? <RefreshCw size={14} /> : null}
          </Button>
        </Tooltip>
        {onCheckSkillUpdates ? (
          <Button variant="secondary" size="sm" loading={Boolean(checkingUpdates)} data-testid="capabilities-check-updates-btn" onClick={onCheckSkillUpdates}>
            {!checkingUpdates ? <RefreshCw size={13} /> : null}<span>检查更新</span>
          </Button>
        ) : null}
        <Button variant="secondary" size="sm" loading={importing} onClick={onScanImport}>
          <ScanSearch size={13} /><span>扫描导入</span>
        </Button>
        <Button variant="secondary" size="sm" onClick={onNewMcp}>
          <Server size={13} /><span>新建 MCP</span>
        </Button>
        <Button variant="cta" size="sm" onClick={onNewSkill}>
          <Plus size={13} /><span>新建 Skill</span>
        </Button>
      </div>
    </header>
  );
}

function SkillSourceBadge({ item }: { readonly item: AbstractCapabilityItem }) {
  if (item.skillSource === 'mbot') {
    return (
      <>
        <Badge tone="ok" size="xs">{item.sourceBadge ?? 'MBot'}</Badge>
        <Badge tone="outline" size="xs">全局</Badge>
      </>
    );
  }
  if (item.skillSource === 'bot-pool') {
    return <Badge tone="info" size="xs">{item.sourceBadge ?? 'Bot 专用库'}</Badge>;
  }
  const isExternal = Boolean(item.skillSource);
  const sourceEl = item.sourceBadge && item.skillSource ? (
    <Badge tone={SKILL_SOURCE_TONE[item.skillSource]} size="xs">{item.sourceBadge}</Badge>
  ) : null;
  if (!isExternal) return sourceEl;
  const stateEl = item.imported
    ? <Badge tone="ok" size="xs">已导入</Badge>
    : item.readOnly ? <Badge tone="outline" size="xs">只读</Badge> : null;
  return <>{sourceEl}{stateEl}</>;
}

function SkillUpdateStatusBadge({ id, status }: { readonly id: string; readonly status?: SkillUpdateStatus }) {
  if (status === 'update-available') {
    return <Badge tone="warn" size="xs" data-testid={`skill-update-badge-${id}`}>有更新</Badge>;
  }
  if (status === 'local-modified') return <Badge tone="info" size="xs">本地已改</Badge>;
  if (status === 'source-missing') return <Badge tone="danger" size="xs">源缺失</Badge>;
  return null;
}

function CapabilityCardBadges({ item }: { readonly item: AbstractCapabilityItem }) {
  if (item.kind === 'skill') {
    return (
      <div className="mbot-cap-card__badges">
        <SkillSourceBadge item={item} />
        <SkillUpdateStatusBadge id={item.id} status={item.updateStatus} />
      </div>
    );
  }
  const isMcp = item.kind === 'mcp';
  return (
    <div className="mbot-cap-card__badges">
      <Badge tone={isMcp ? 'info' : 'neutral'} size="xs" mono={isMcp}>
        {isMcp ? item.metaTag : '内置受管'}
      </Badge>
    </div>
  );
}

interface CapabilityCardActionProps {
  readonly item: AbstractCapabilityItem;
  readonly importingKey?: string | null;
  readonly syncingSkillId?: string | null;
  readonly onInspect: (item: AbstractCapabilityItem) => void;
  readonly onEdit: (item: AbstractCapabilityItem) => void;
  readonly onDelete: (item: AbstractCapabilityItem) => void;
  readonly onImportDiscoveredSkill?: (item: AbstractCapabilityItem) => void;
  readonly onSyncSkillUpdate?: (item: AbstractCapabilityItem) => void;
}

function CapabilityCardActions({
  item, importingKey, syncingSkillId, onInspect, onEdit, onDelete, onImportDiscoveredSkill, onSyncSkillUpdate,
}: CapabilityCardActionProps) {
  if (item.readOnly) {
    return (
      <div className="mbot-cap-actions">
        <Button type="button" variant="ghost" size="xs" onClick={() => onInspect(item)}>
          <Info size={12} /><span>详情</span>
        </Button>
        {item.canImport && onImportDiscoveredSkill ? (
          <Button type="button" variant="secondary" size="xs" loading={importingKey === item.key} onClick={() => onImportDiscoveredSkill(item)}>
            <Download size={12} /><span>导入到 MBot</span>
          </Button>
        ) : null}
      </div>
    );
  }
  const canSync = item.kind === 'skill' && item.updateStatus === 'update-available' && Boolean(onSyncSkillUpdate);
  return (
    <div className="mbot-cap-actions">
      {canSync ? (
        <Button type="button" variant="cta" size="xs" loading={syncingSkillId === item.id} data-testid={`skill-sync-update-btn-${item.id}`} onClick={() => onSyncSkillUpdate?.(item)}>
          <Download size={12} /><span>更新</span>
        </Button>
      ) : null}
      <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(item)}><Pencil size={12} /><span>配置</span></Button>
      <Button type="button" variant="ghost" size="xs" onClick={() => onDelete(item)} aria-label={`移除能力 ${item.name}`}><Trash2 size={12} /><span>移除</span></Button>
    </div>
  );
}

export function AbstractCapabilityCard({
  item, importingKey, syncingSkillId, onInspect, onEdit, onDelete, onImportDiscoveredSkill, onSyncSkillUpdate,
}: CapabilityCardActionProps) {
  const partnerNames = item.usedByPartnerNames.join('、');
  const hasUsage = item.usedByPartnerIds.length > 0;
  const usageLabel = hasUsage ? `${item.usedByPartnerIds.length} 位伙伴已启用` : '未分配伙伴';
  const hasUpdate = item.updateStatus === 'update-available';

  return (
    <article className={`mbot-cap-card${hasUpdate ? ' mbot-cap-card--update-available' : ''}`} data-testid={`capability-card-${item.kind}-${item.id}`}>
      <div className="mbot-cap-card__head">
        <div className="mbot-cap-card__title-wrap">
          <span className={`mbot-cap-card__icon mbot-cap-card__icon--${item.kind}`}><KindIcon kind={item.kind} /></span>
          <div className="mbot-cap-card__title-meta">
            <div className="mbot-cap-card__name" title={item.name}>{item.name}</div>
            <div className="mbot-cap-card__meta" title={item.endpointOrPath || item.id}>{formatCardSubtitle(item)}</div>
          </div>
        </div>
        <CapabilityCardBadges item={item} />
      </div>
      <div className="mbot-cap-card__desc" title={item.summary || undefined}>{item.summary || '暂无能力描述'}</div>
      <div className="mbot-cap-card__foot">
        <span className={`mbot-cap-usage${hasUsage ? ' mbot-cap-usage--active' : ''}`} title={partnerNames || '可在伙伴设置「能力」页按需启用'}>
          <Users size={11} aria-hidden="true" />
          <span>{usageLabel}</span>
        </span>
        <CapabilityCardActions item={item} importingKey={importingKey} syncingSkillId={syncingSkillId} onInspect={onInspect} onEdit={onEdit} onDelete={onDelete} onImportDiscoveredSkill={onImportDiscoveredSkill} onSyncSkillUpdate={onSyncSkillUpdate} />
      </div>
    </article>
  );
}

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
  return (
    <form id="mbot-cap-skill-form" className="mbot-cap-modal-form" onSubmit={onSubmit}>
      <div className="mbot-cap-form__row">
        <Input size="sm" placeholder="Skill ID (如 code-audit)" aria-label="Skill ID" value={form.id} disabled={form.mode === 'edit'} onChange={(e) => onChange({ ...form, id: e.target.value })} />
        <Input size="sm" placeholder="显示名称" aria-label="Skill 名称" value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })} />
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
          <span className="mbot-cap-pool-label">所属技能池</span>
          <Badge tone={form.pool === 'bot' ? 'info' : 'outline'} size="xs">
            {form.pool === 'bot' ? 'Bot 专用库 (bot-skills)' : '全局 (Global)'}
          </Badge>
        </div>
      )}
      <Input size="sm" placeholder="一句话职责描述" aria-label="Skill 描述" value={form.description} onChange={(e) => onChange({ ...form, description: e.target.value })} />
      <Textarea rows={6} placeholder="SKILL.md 指令与流程正文（可选）" aria-label="Skill 正文" value={form.content} onChange={(e) => onChange({ ...form, content: e.target.value })} />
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
  return (
    <Dialog
      open={form !== null}
      onClose={() => !saving && onClose()}
      title={form?.mode === 'edit' ? `配置技能包「${form.name || form.id}」` : '新建技能包 (Skill)'}
      description="全局池可在对话输入框用 / 直接调用；Bot 专用库技能仅保存在 bot-skills/ 并按伙伴授权软链接挂载。"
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
      {form ? <SkillEditorFormBody form={form} partners={partners} saving={saving} onChange={onChange} onSubmit={onSubmit} /> : null}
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

function InspectDialogPathRow({
  item,
  onOpenFile,
}: {
  readonly item: AbstractCapabilityItem;
  readonly onOpenFile: (filePath: string) => void;
}) {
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
            {copied ? <Check size={12} /> : <Copy size={12} />}<span>{copied ? '已复制' : `/${item.id}`}</span>
          </Button>
        ) : null}
        {filePath && !filePath.startsWith('mbot-runtime://') ? (
          <Button type="button" variant="secondary" size="xs" onClick={() => onOpenFile(filePath)}>
            <ExternalLink size={12} /><span>打开 SKILL.md</span>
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
          <span>{item.kind === 'runtime' ? '工作台基础受管能力，按会话需要自动介入。' : '尚未在伙伴设置中单独启用，可在输入框使用 / 直接调用。'}</span>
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
  const handleOpenFile = (filePath: string): void => { openFileViewer({ filePath }); onClose(); };
  return (
    <Dialog
      open={item !== null}
      onClose={onClose}
      title={item?.name ?? '能力详情'}
      description={item ? `${formatCardSubtitle(item)} · ${item.metaTag}` : undefined}
      maxWidth="md"
      footer={
        <div className="mbot-cap-actions" style={{ justifyContent: 'flex-end', width: '100%' }}>
          {item?.canImport && onImportDiscoveredSkill ? (
            <Button type="button" variant="secondary" size="sm" loading={importingKey === item.key} onClick={() => onImportDiscoveredSkill(item)}>
              <Download size={13} /><span>导入到 MBot</span>
            </Button>
          ) : null}
          <Button type="button" variant="primary" size="sm" onClick={onClose}>关闭</Button>
        </div>
      }
    >
      {item ? <InspectDialogBody item={item} onOpenFile={handleOpenFile} /> : null}
    </Dialog>
  );
}
