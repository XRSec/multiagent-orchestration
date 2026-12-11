/**
 * Purpose: Cindy BotCapabilitySettings-inspired Capabilities sub-page ('能力') with search, enabled-first sort, and FOLD = 4 collapse.
 * Context: Manages partner skillGrants, partner-local MCP rows, and nativeTools allowlist inside PartnerSettingsPanel.
 * Exports/Usage: Export PartnerCapabilitiesSubpage from './PartnerCapabilitiesSubpage.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts, ./partnerSettingsModel.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Pin, Plus, Search, X } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { COMMON_NATIVE_TOOLS, READONLY_TOOL_PRESET, type PartnerEditorDraft } from './partnerEditorModel.ts';
import { PartnerBotSkillImportDialog } from './PartnerBotSkillImportDialog.tsx';
import { PartnerMcpEditor } from './PartnerMcpEditor.tsx';
import {
  buildSkillGrantTogglePatch,
  buildSkillPinTogglePatch,
  mergePartnerSkillPoolItems,
  sortAndFoldCapabilities,
  type CapabilityToggleItem,
} from './partnerSettingsModel.ts';

function CapabilityFoldButton({ expanded, hiddenCount, onToggle }: { readonly expanded: boolean; readonly hiddenCount: number; readonly onToggle: () => void }) {
  return (
    <button type="button" className="mbot-cindy-fold-btn" onClick={onToggle}>
      {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      <span>{expanded ? '收起部分项' : `展开其余 ${hiddenCount} 项`}</span>
    </button>
  );
}

function SkillToggleRow({ item, readOnly, onToggle, onPin }: {
  readonly item: CapabilityToggleItem;
  readonly readOnly: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onPin: (pinned: boolean) => void;
}) {
  return (
    <div className="mbot-cindy-cap-row">
      <div className="mbot-cindy-cap-row__info">
        <div className="mbot-cindy-cap-row__title">
          <span>{item.name}</span>
          <span className="mbot-cindy-cap-row__id">@{item.id}</span>
          {item.pool ? (
            <Badge tone={item.pool === 'bot' ? 'info' : 'outline'} size="xs">
              {item.pool === 'bot' ? 'Bot 专用库' : '全局'}
            </Badge>
          ) : null}
        </div>
        <div className="mbot-cindy-cap-row__desc">{item.description}</div>
      </div>
      <div className="mbot-cindy-cap-row__actions">
        <button
          type="button"
          disabled={readOnly || !item.enabled}
          aria-pressed={Boolean(item.pinned)}
          aria-label={`置顶技能 ${item.name}`}
          className={`mbot-pedit-pin-btn${item.pinned ? ' mbot-pedit-pin-btn--active' : ''}`}
          onClick={() => onPin(!item.pinned)}
        >
          <Pin size={11} aria-hidden="true" />
          <span>{item.pinned ? '已置顶' : '置顶'}</span>
        </button>
        <Switch checked={item.enabled} disabled={readOnly} ariaLabel={`启用技能 ${item.name}`} onCheckedChange={onToggle} />
      </div>
    </div>
  );
}

function SkillsCapabilityHeader({ enabledCount, totalCount, readOnly, onOpenImport }: {
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly readOnly: boolean;
  readonly onOpenImport: () => void;
}) {
  return (
    <div className="mbot-pedit-section__head">
      <div className="mbot-pedit-section__title-wrap">
        <span className="mbot-pedit-section__title">技能包 (Skills)</span>
        <Badge tone="outline" size="xs" mono>{`${enabledCount} / ${totalCount}`}</Badge>
      </div>
      {!readOnly ? (
        <Button type="button" variant="secondary" size="xs" data-testid="partner-add-bot-skill-btn" onClick={onOpenImport}>
          <Plus size={12} /><span>导入 / 新增 Bot 技能</span>
        </Button>
      ) : null}
    </div>
  );
}

function SkillsCapabilityGroup({ draft, query, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly query: string;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const globalSkills = useDaemonStore((s) => s.capabilities.skills);
  const botSkills = useDaemonStore((s) => s.capabilities.botSkills);
  const [expanded, setExpanded] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const items = useMemo(
    () => mergePartnerSkillPoolItems(globalSkills, botSkills, draft.skillGrants),
    [globalSkills, botSkills, draft.skillGrants],
  );
  const folded = useMemo(() => sortAndFoldCapabilities(items, query, expanded), [items, query, expanded]);

  return (
    <div className="mbot-pedit-section">
      <SkillsCapabilityHeader enabledCount={folded.enabledCount} totalCount={items.length} readOnly={readOnly} onOpenImport={() => setImportOpen(true)} />
      {folded.visible.length === 0 ? (
        <div className="mbot-pedit-hint">没有匹配的技能包；可点击「导入 / 新增 Bot 技能」或在「能力库」中新增/导入。</div>
      ) : (
        <div className="mbot-cindy-cap-list">
          {folded.visible.map((item) => (
            <SkillToggleRow
              key={item.id}
              item={item}
              readOnly={readOnly}
              onToggle={(v) => onPatch(buildSkillGrantTogglePatch(draft, item.id, v))}
              onPin={(p) => onPatch(buildSkillPinTogglePatch(draft, item.id, p))}
            />
          ))}
        </div>
      )}
      {folded.canToggleFold ? <CapabilityFoldButton expanded={expanded} hiddenCount={folded.hiddenCount} onToggle={() => setExpanded((v) => !v)} /> : null}
      <PartnerBotSkillImportDialog open={importOpen} partnerId={draft.id} onClose={() => setImportOpen(false)} onBoundSkill={(skillId) => onPatch(buildSkillGrantTogglePatch(draft, skillId, true))} />
    </div>
  );
}

function NativeToolsHeader({ enabledCount, totalCount, readOnly, onPreset }: {
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly readOnly: boolean;
  readonly onPreset: (next: string[]) => void;
}) {
  return (
    <div className="mbot-pedit-section__head">
      <div className="mbot-pedit-section__title-wrap">
        <span className="mbot-pedit-section__title">原生工具白名单 (nativeTools)</span>
        <Badge tone="outline" size="xs" mono>{`${enabledCount} / ${totalCount}`}</Badge>
      </div>
      {!readOnly ? (
        <div className="mbot-pedit-section__btns">
          <Button type="button" variant="ghost" size="xs" onClick={() => onPreset([...READONLY_TOOL_PRESET])}>仅只读</Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => onPreset(COMMON_NATIVE_TOOLS.map((t) => t.id))}>全选常用</Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => onPreset([])}>清空</Button>
        </div>
      ) : null}
    </div>
  );
}

function NativeToolsCapabilityGroup({ nativeTools, query, readOnly, onChange }: {
  readonly nativeTools: readonly string[];
  readonly query: string;
  readonly readOnly: boolean;
  readonly onChange: (next: string[]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [customInput, setCustomInput] = useState('');
  const items = useMemo<CapabilityToggleItem[]>(() => {
    const selected = new Set(nativeTools);
    const list: CapabilityToggleItem[] = COMMON_NATIVE_TOOLS.map((t) => ({ id: t.id, name: t.id, description: t.hint, enabled: selected.has(t.id) }));
    const commonIds = new Set(COMMON_NATIVE_TOOLS.map((t) => t.id));
    for (const extra of nativeTools) if (!commonIds.has(extra)) list.push({ id: extra, name: extra, description: '自定义原生工具白名单', enabled: true });
    return list;
  }, [nativeTools]);

  const folded = useMemo(() => sortAndFoldCapabilities(items, query, expanded), [items, query, expanded]);
  const toggleTool = (id: string, enabled: boolean): void => {
    if (!readOnly) onChange(enabled ? Array.from(new Set([...nativeTools, id])) : nativeTools.filter((t) => t !== id));
  };

  return (
    <div className="mbot-pedit-section">
      <NativeToolsHeader enabledCount={folded.enabledCount} totalCount={items.length} readOnly={readOnly} onPreset={(base) => onChange(base.length === COMMON_NATIVE_TOOLS.length ? Array.from(new Set([...base, ...nativeTools])) : base)} />
      <div className="mbot-cindy-cap-list">
        {folded.visible.map((tool) => (
          <div key={tool.id} className="mbot-cindy-cap-row">
            <div className="mbot-cindy-cap-row__info">
              <div className="mbot-cindy-cap-row__title mbot-cindy-cap-row__title--mono">{tool.name}</div>
              <div className="mbot-cindy-cap-row__desc">{tool.description}</div>
            </div>
            <Switch checked={tool.enabled} disabled={readOnly} ariaLabel={`启用工具 ${tool.name}`} onCheckedChange={(v) => toggleTool(tool.id, v)} />
          </div>
        ))}
      </div>
      {folded.canToggleFold ? <CapabilityFoldButton expanded={expanded} hiddenCount={folded.hiddenCount} onToggle={() => setExpanded((v) => !v)} /> : null}
      {!readOnly ? (
        <div className="mbot-custom-tools-bar">
          <Input size="sm" value={customInput} onChange={(e) => setCustomInput(e.target.value)} placeholder="添加自定义工具名 (如 invoke_subagent)…" aria-label="添加自定义工具名" />
          <Button type="button" variant="secondary" size="sm" onClick={() => { const c = customInput.trim(); if (c) { toggleTool(c, true); setCustomInput(''); } }}>添加</Button>
        </div>
      ) : null}
    </div>
  );
}

function matchesMbotControlQuery(query: string): boolean {
  const clean = query.trim().toLowerCase();
  if (!clean) return true;
  return 'mbot-control mbot 管理控制面 控制面 创建伙伴 修改配置 派发对话 高权限'.includes(clean);
}

function MbotControlCapabilityGroup({ draft, query, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly query: string;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  if (!matchesMbotControlQuery(query)) return null;
  return (
    <div className="mbot-pedit-section" data-testid="partner-cap-mbot-control">
      <div className="mbot-pedit-section__head">
        <div className="mbot-pedit-section__title-wrap">
          <span className="mbot-pedit-section__title">控制面与编排能力</span>
          <Badge tone="warn" size="xs">高权限 · 仅默认对 @default 开启</Badge>
        </div>
      </div>
      <div className="mbot-cindy-cap-row">
        <div className="mbot-cindy-cap-row__info">
          <div className="mbot-cindy-cap-row__title">
            <span>MBot 管理控制面 (创建伙伴 / 修改配置 / 派发对话)</span>
            <span className="mbot-cindy-cap-row__id">@mbot-control</span>
          </div>
          <div className="mbot-cindy-cap-row__desc mbot-cindy-cap-row__desc--wrap">
            受管子 Harness 强制禁用；不暴露权限审批或明文密钥
          </div>
        </div>
        <div className="mbot-cindy-cap-row__actions">
          <Switch
            checked={draft.mbotControlEnabled}
            disabled={readOnly}
            ariaLabel="启用 MBot 管理控制面"
            onCheckedChange={(checked) => onPatch({ mbotControlEnabled: checked })}
          />
        </div>
      </div>
    </div>
  );
}

export function PartnerCapabilitiesSubpage({ draft, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const skillsLen = useDaemonStore((s) => s.capabilities.skills.length + (s.capabilities.botSkills?.length ?? 0));
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (skillsLen === 0) void daemonStore.loadCapabilities().catch(() => undefined);
  }, [skillsLen]);

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-capabilities">
      <Input
        size="sm"
        value={query}
        placeholder="搜索技能包、原生工具或控制面…"
        aria-label="搜索伙伴能力"
        leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />}
        trailing={query ? <Button type="button" variant="ghost" size="xs" iconOnly aria-label="清空能力搜索" onClick={() => setQuery('')}><X size={12} /></Button> : null}
        onChange={(e) => setQuery(e.target.value)}
      />
      <MbotControlCapabilityGroup draft={draft} query={query} readOnly={readOnly} onPatch={onPatch} />
      <SkillsCapabilityGroup draft={draft} query={query} readOnly={readOnly} onPatch={onPatch} />
      <NativeToolsCapabilityGroup nativeTools={draft.nativeTools} query={query} readOnly={readOnly} onChange={(nativeTools) => onPatch({ nativeTools })} />
      <PartnerMcpEditor rows={draft.mcpRows} readOnly={readOnly} onChange={(mcpRows) => onPatch({ mcpRows })} />
    </div>
  );
}
