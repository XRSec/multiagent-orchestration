/**
 * Purpose: Unified Capabilities Registry Hub managing Skills, MCP Servers, and built-in Runtime capabilities with grouped sections, source sub-filters, and Dialog CRUD.
 * Context: Mounted as the 'capabilities' tab inside SettingsView ('能力库'); tracks live partner usage counts and discovered Gemini/workspace skills.
 * Exports/Usage: Export CapabilitiesHubSection from './CapabilitiesHubSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./capabilitiesModel.ts, ./CapabilitiesHubForms.tsx.
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Cpu, Search, Server, Sparkles, X } from 'lucide-react';
import { Badge, Button, Input, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { DiscoveredSkillSource, ImportLocalCapabilitiesResult, SkillPoolKind } from '../../types/index.ts';
import {
  buildAbstractCapabilities,
  countCapabilitiesByKind,
  filterAbstractCapabilities,
  type AbstractCapabilityItem,
  type CapabilitiesHubTab,
  type CapabilityFilterTab,
  type CapabilityKind,
} from './capabilitiesModel.ts';
import { CapabilitiesPluginsSection } from './CapabilitiesPluginsSection.tsx';
import {
  AbstractCapabilityCard,
  CapabilitiesHeader,
  McpEditorDialog,
  RuntimeCapabilityDialog,
  SkillEditorDialog,
  type CapabilityFeedback,
  type McpFormState,
  type SkillFormState,
} from './CapabilitiesHubForms.tsx';
import { ImportDiscoveredSkillDialog, ScanImportDialog } from './CapabilitiesImportDialogs.tsx';
import './capabilities.css';

type SkillSourceFilter = 'all' | DiscoveredSkillSource;

const SKILL_SOURCE_FILTERS: readonly { id: SkillSourceFilter; label: string }[] = [
  { id: 'all', label: '全部来源' },
  { id: 'mbot', label: 'MBot 全局' },
  { id: 'bot-pool', label: 'Bot 专用库' },
  { id: 'gemini-native', label: 'Gemini 原生' },
  { id: 'workspace', label: '工作区项目' },
  { id: 'partner', label: '伙伴私有' },
];

const GROUP_SECTIONS: readonly { kind: CapabilityKind; title: string; hint: string }[] = [
  { kind: 'skill', title: '技能包 · Skills', hint: '可在输入框用 / 随叫随用' },
  { kind: 'mcp', title: '外部工具 · MCP', hint: '标准本地进程或 HTTP/SSE 扩展' },
  { kind: 'runtime', title: '内置受管引擎 · Runtime', hint: '工作台核心能力，按需介入' },
];

async function runScanPreview(
  setImporting: (v: boolean) => void,
  setScanPreview: (res: ImportLocalCapabilitiesResult | null) => void,
  setFeedback: (fb: CapabilityFeedback) => void,
) {
  setImporting(true);
  setFeedback(null);
  try {
    const preview = await daemonStore.importLocalCapabilities({ dryRun: true });
    if (preview.scanned.skills.length === 0 && preview.scanned.mcpServers.length === 0) {
      setFeedback({ kind: 'ok', text: '本地扫描完成，未发现可导入的新增 Skill 或 MCP 服务。' });
      return;
    }
    setScanPreview(preview);
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '本地能力扫描失败。' });
  } finally {
    setImporting(false);
  }
}

async function runScanImportConfirm(
  preview: ImportLocalCapabilitiesResult | null,
  target: { pool: SkillPoolKind; partnerId?: string },
  setImporting: (v: boolean) => void,
  setScanPreview: (res: ImportLocalCapabilitiesResult | null) => void,
  setFeedback: (fb: CapabilityFeedback) => void,
) {
  if (!preview) return;
  setImporting(true);
  setFeedback(null);
  try {
    const skillIds = preview.scanned.skills.map((s) => s.id);
    const mcpNames = preview.scanned.mcpServers.map((m) => m.name);
    const res = await daemonStore.importLocalCapabilities({
      skillIds,
      mcpNames,
      pool: target.pool,
      ...(target.pool === 'bot' && target.partnerId ? { partnerId: target.partnerId } : {}),
    });
    setScanPreview(null);
    const poolLabel = target.pool === 'bot' ? 'Bot 专用库' : '全局池';
    setFeedback({ kind: 'ok', text: `扫描导入完成（${poolLabel}）：新增 ${res.imported.skills.length} 个技能包、${res.imported.mcpServers.length} 个 MCP 服务。` });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '本地能力扫描导入失败。' });
  } finally {
    setImporting(false);
  }
}

async function submitSkillForm(
  skillForm: SkillFormState | null,
  setSaving: (v: boolean) => void,
  setSkillForm: (v: SkillFormState | null) => void,
  setFeedback: (fb: CapabilityFeedback) => void,
) {
  if (!skillForm || !skillForm.id.trim() || !skillForm.name.trim()) return;
  setSaving(true);
  setFeedback(null);
  const pool: SkillPoolKind = skillForm.pool ?? 'global';
  const partnerId = pool === 'bot' ? skillForm.partnerId?.trim() : undefined;
  try {
    await daemonStore.saveCapabilitySkill(skillForm.mode, {
      id: skillForm.id.trim(),
      name: skillForm.name.trim(),
      description: skillForm.description.trim(),
      ...(skillForm.content.trim() ? { content: skillForm.content } : {}),
      pool,
      ...(partnerId ? { partnerId } : {}),
    });
    setSkillForm(null);
    setFeedback({ kind: 'ok', text: `已保存技能包「${skillForm.name.trim()}」。` });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '保存技能包失败。' });
  } finally {
    setSaving(false);
  }
}

async function submitMcpForm(
  mcpForm: McpFormState | null,
  setSaving: (v: boolean) => void,
  setMcpForm: (v: McpFormState | null) => void,
  setFeedback: (fb: CapabilityFeedback) => void,
) {
  if (!mcpForm || !mcpForm.name.trim()) return;
  setSaving(true);
  setFeedback(null);
  try {
    await daemonStore.saveCapabilityMcp(mcpForm.mode, {
      name: mcpForm.name.trim(),
      transport: mcpForm.transport,
      ...(mcpForm.transport === 'stdio'
        ? { command: mcpForm.command.trim(), args: mcpForm.argsText.trim().split(/\s+/).filter(Boolean) }
        : { url: mcpForm.url.trim() }),
    });
    setMcpForm(null);
    setFeedback({ kind: 'ok', text: `已保存 MCP 服务「${mcpForm.name.trim()}」。` });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '保存 MCP 服务失败。' });
  } finally {
    setSaving(false);
  }
}

async function runImportDiscoveredSkill(
  target: { item: AbstractCapabilityItem; pool: SkillPoolKind; partnerId?: string },
  activeCwd: string | undefined,
  setImportingKey: (key: string | null) => void,
  setImportTarget: (item: AbstractCapabilityItem | null) => void,
  setFeedback: (fb: CapabilityFeedback) => void,
) {
  const raw = target.item.rawDiscoveredSkill;
  if (!raw) return;
  setImportingKey(target.item.key);
  setFeedback(null);
  try {
    await daemonStore.importDiscoveredSkill({
      id: raw.id,
      sourceDir: raw.sourceDir,
      ...(activeCwd ? { cwd: activeCwd } : {}),
      pool: target.pool,
      ...(target.pool === 'bot' && target.partnerId ? { partnerId: target.partnerId } : {}),
    });
    setImportTarget(null);
    const poolPath = target.pool === 'bot' ? 'bot-skills/' : '.mbot/skills/';
    setFeedback({ kind: 'ok', text: `已将技能「${target.item.name}」导入到 ${poolPath}` });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '导入技能失败。' });
  } finally {
    setImportingKey(null);
  }
}

async function runCheckSkillUpdates(setFeedback: (fb: CapabilityFeedback) => void) {
  setFeedback(null);
  try {
    const snap = await daemonStore.getSkillUpdates(true);
    const entries = Object.values(snap?.items ?? {});
    const updateCount = entries.filter((e) => e.status === 'update-available').length;
    setFeedback({
      kind: 'ok',
      text: updateCount > 0 ? `检查完成：发现 ${updateCount} 个已导入技能有可用更新。` : '检查完成：已导入技能均为最新状态。',
    });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '检查技能更新失败。' });
  }
}

async function runSyncSkillUpdate(item: AbstractCapabilityItem, setFeedback: (fb: CapabilityFeedback) => void) {
  setFeedback(null);
  try {
    await daemonStore.syncSkillUpdate(item.id);
    setFeedback({ kind: 'ok', text: `已将技能「${item.name}」同步至源目录最新版本。` });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '同步技能更新失败。' });
  }
}

function useCapabilitiesHubActions(activeCwd?: string) {
  const [skillForm, setSkillForm] = useState<SkillFormState | null>(null);
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null);
  const [inspectItem, setInspectItem] = useState<AbstractCapabilityItem | null>(null);
  const [importTarget, setImportTarget] = useState<AbstractCapabilityItem | null>(null);
  const [scanPreview, setScanPreview] = useState<ImportLocalCapabilitiesResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<CapabilityFeedback>(null);

  const openEdit = (item: AbstractCapabilityItem): void => {
    if (item.kind === 'skill' && item.rawSkill) {
      setSkillForm({
        mode: 'edit',
        id: item.rawSkill.id,
        name: item.rawSkill.name,
        description: item.rawSkill.description,
        content: item.rawSkill.content ?? '',
        pool: item.pool ?? item.rawSkill.pool ?? 'global',
        partnerId: '',
      });
    } else if (item.kind === 'mcp' && item.rawMcp) {
      setMcpForm({ mode: 'edit', name: item.rawMcp.name, transport: item.rawMcp.transport, command: item.rawMcp.command ?? '', argsText: (item.rawMcp.args ?? []).join(' '), url: item.rawMcp.url ?? '' });
    }
  };

  const removeItem = (item: AbstractCapabilityItem): void => {
    if (item.kind === 'skill') void daemonStore.removeCapabilitySkill(item.id, item.pool);
    else if (item.kind === 'mcp') void daemonStore.removeCapabilityMcp(item.id);
  };

  return {
    skillForm, setSkillForm, mcpForm, setMcpForm, inspectItem, setInspectItem,
    importTarget, setImportTarget, scanPreview, setScanPreview,
    saving, importing, importingKey, feedback, setFeedback,
    onSkillSubmit: (e: FormEvent) => { e.preventDefault(); void submitSkillForm(skillForm, setSaving, setSkillForm, setFeedback); },
    onMcpSubmit: (e: FormEvent) => { e.preventDefault(); void submitMcpForm(mcpForm, setSaving, setMcpForm, setFeedback); },
    openEdit, removeItem,
    scanImport: () => void runScanPreview(setImporting, setScanPreview, setFeedback),
    confirmScanImport: (target: { pool: SkillPoolKind; partnerId?: string }) =>
      void runScanImportConfirm(scanPreview, target, setImporting, setScanPreview, setFeedback),
    openImportDiscovered: (item: AbstractCapabilityItem) => { setInspectItem(null); setImportTarget(item); },
    confirmImportDiscovered: (target: { item: AbstractCapabilityItem; pool: SkillPoolKind; partnerId?: string }) =>
      void runImportDiscoveredSkill(target, activeCwd, setImportingKey, setImportTarget, setFeedback),
    checkSkillUpdates: () => void runCheckSkillUpdates(setFeedback),
    syncSkillUpdate: (item: AbstractCapabilityItem) => void runSyncSkillUpdate(item, setFeedback),
  };
}

function countSkillsBySource(items: readonly AbstractCapabilityItem[]): Record<SkillSourceFilter, number> {
  const counts: Record<SkillSourceFilter, number> = { all: 0, mbot: 0, 'bot-pool': 0, 'gemini-native': 0, workspace: 0, partner: 0 };
  for (const item of items) {
    if (item.kind !== 'skill') continue;
    counts.all += 1;
    if (item.skillSource) counts[item.skillSource] += 1;
  }
  return counts;
}

function useCapabilitiesHubData(filterTab: CapabilityFilterTab, sourceFilter: SkillSourceFilter, query: string) {
  const capabilities = useDaemonStore((s) => s.capabilities);
  const discoveredSkills = useDaemonStore((s) => s.discoveredSkills);
  const partners = useDaemonStore((s) => s.partners);
  const loading = useDaemonStore((s) => s.capabilitiesLoading);
  const updatesState = useSyncExternalStore(
    daemonStore.subscribeSkillUpdates,
    daemonStore.getSkillUpdatesState,
    daemonStore.getSkillUpdatesState,
  );
  const activeCwd = useDaemonStore((s) => {
    const conv = s.activeConversationId ? s.conversations.find((c) => c.id === s.activeConversationId) : undefined;
    return conv?.cwd || s.settings.defaultCwd || undefined;
  });

  const refresh = () => {
    void daemonStore.loadCapabilities().catch(() => undefined);
    void daemonStore.loadDiscoveredSkills(activeCwd ? { cwd: activeCwd } : undefined).catch(() => undefined);
  };

  useEffect(() => {
    refresh();
    void daemonStore.getSkillUpdates(false).catch(() => undefined);
  }, [activeCwd]);

  const allItems = useMemo(
    () => buildAbstractCapabilities(capabilities, partners, discoveredSkills, updatesState.skillUpdates),
    [capabilities, partners, discoveredSkills, updatesState.skillUpdates],
  );
  const counts = useMemo(() => countCapabilitiesByKind(allItems), [allItems]);
  const skillSourceCounts = useMemo(() => countSkillsBySource(allItems), [allItems]);
  const visible = useMemo(() => {
    const base = filterAbstractCapabilities(allItems, { kind: filterTab, query });
    if (filterTab !== 'skill' || sourceFilter === 'all') return base;
    return base.filter((item) => item.skillSource === sourceFilter);
  }, [allItems, filterTab, sourceFilter, query]);
  return { loading, activeCwd, partners, counts, skillSourceCounts, visible, refresh, checkingUpdates: updatesState.checkingSkillUpdates, syncingSkillId: updatesState.syncingSkillId };
}

function GroupKindIcon({ kind }: { readonly kind: CapabilityKind }) {
  if (kind === 'skill') return <Sparkles size={13} aria-hidden="true" />;
  if (kind === 'mcp') return <Server size={13} aria-hidden="true" />;
  return <Cpu size={13} aria-hidden="true" />;
}

function SkillSourceSubfilterBar({
  sourceFilter,
  counts,
  onSelect,
}: {
  readonly sourceFilter: SkillSourceFilter;
  readonly counts: Record<SkillSourceFilter, number>;
  readonly onSelect: (next: SkillSourceFilter) => void;
}) {
  const available = SKILL_SOURCE_FILTERS.filter((opt) => opt.id === 'all' || counts[opt.id] > 0);
  if (available.length <= 2) return null;
  return (
    <div className="mbot-cap-subfilters" role="group" aria-label="按技能来源筛选">
      <span className="mbot-cap-subfilter-label">来源</span>
      {available.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className={`mbot-cap-pill${sourceFilter === opt.id ? ' mbot-cap-pill--active' : ''}`}
          aria-pressed={sourceFilter === opt.id}
          onClick={() => onSelect(opt.id)}
        >
          <span>{opt.label}</span>
          <span className="mbot-cap-pill__count">{counts[opt.id]}</span>
        </button>
      ))}
    </div>
  );
}

interface CapabilitiesGridBodyProps {
  readonly items: readonly AbstractCapabilityItem[];
  readonly grouped: boolean;
  readonly importingKey: string | null;
  readonly syncingSkillId: string | null;
  readonly onInspect: (item: AbstractCapabilityItem) => void;
  readonly onEdit: (item: AbstractCapabilityItem) => void;
  readonly onDelete: (item: AbstractCapabilityItem) => void;
  readonly onImportDiscovered: (item: AbstractCapabilityItem) => void;
  readonly onSyncSkillUpdate: (item: AbstractCapabilityItem) => void;
}

function CapabilityCardList(props: Omit<CapabilitiesGridBodyProps, 'grouped'>) {
  return (
    <div className="mbot-cap-grid">
      {props.items.map((item) => (
        <AbstractCapabilityCard
          key={item.key}
          item={item}
          importingKey={props.importingKey}
          syncingSkillId={props.syncingSkillId}
          onInspect={props.onInspect}
          onEdit={props.onEdit}
          onDelete={props.onDelete}
          onImportDiscoveredSkill={props.onImportDiscovered}
          onSyncSkillUpdate={props.onSyncSkillUpdate}
        />
      ))}
    </div>
  );
}

function CapabilitiesGridBody({ grouped, ...cardProps }: CapabilitiesGridBodyProps) {
  if (cardProps.items.length === 0) {
    return <div className="mbot-cap-empty">未找到匹配的能力条目；可切换分类、清空搜索词或新建 Skill / MCP。</div>;
  }
  if (!grouped) return <CapabilityCardList {...cardProps} />;
  return (
    <div className="mbot-cap-groups">
      {GROUP_SECTIONS.map((sec) => {
        const subset = cardProps.items.filter((item) => item.kind === sec.kind);
        if (subset.length === 0) return null;
        return (
          <section key={sec.kind} className="mbot-cap-group" aria-label={sec.title}>
            <div className="mbot-cap-group__head">
              <div className="mbot-cap-group__title-wrap">
                <GroupKindIcon kind={sec.kind} />
                <h3 className="mbot-cap-group__title">{sec.title}</h3>
                <Badge tone="neutral" size="xs" mono>{subset.length}</Badge>
              </div>
              <span className="mbot-cap-group__hint">{sec.hint}</span>
            </div>
            <CapabilityCardList {...cardProps} items={subset} />
          </section>
        );
      })}
    </div>
  );
}

export interface CapabilitiesHubSectionProps {
  readonly initialTab?: CapabilitiesHubTab;
}

export function CapabilitiesHubSection({ initialTab = 'all' }: CapabilitiesHubSectionProps) {
  const [filterTab, setFilterTab] = useState<CapabilitiesHubTab>(initialTab);
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>('all');
  const [query, setQuery] = useState('');
  const data = useCapabilitiesHubData(filterTab === 'plugins' ? 'all' : filterTab, sourceFilter, query);
  const act = useCapabilitiesHubActions(data.activeCwd);

  const tabOptions: readonly SegmentedOption<CapabilitiesHubTab>[] = [
    { value: 'all', label: `全部 (${data.counts.all})` },
    { value: 'skill', label: `技能包 (${data.counts.skill})` },
    { value: 'mcp', label: `MCP (${data.counts.mcp})` },
    { value: 'runtime', label: `受管引擎 (${data.counts.runtime})` },
    { value: 'plugins', label: '插件' },
  ];
  const handleSelectTab = (next: CapabilitiesHubTab): void => {
    setFilterTab(next);
    if (next !== 'skill') setSourceFilter('all');
  };

  return (
    <div className="mbot-cap-section" data-testid="capabilities-hub-section">
      <CapabilitiesHeader loading={data.loading} importing={act.importing} checkingUpdates={data.checkingUpdates} onRefresh={data.refresh} onCheckSkillUpdates={act.checkSkillUpdates} onScanImport={act.scanImport} onNewSkill={() => act.setSkillForm({ mode: 'create', id: '', name: '', description: '', content: '', pool: 'global', partnerId: '' })} onNewMcp={() => act.setMcpForm({ mode: 'create', name: '', transport: 'stdio', command: '', argsText: '', url: '' })} />
      {act.feedback ? <div className={`mbot-cap-banner${act.feedback.kind === 'danger' ? ' mbot-cap-banner--danger' : ''}`} role="status">{act.feedback.text}</div> : null}
      <div className="mbot-cap-toolbar">
        <div className="mbot-cap-filterbar">
          <SegmentedControl size="sm" ariaLabel="能力分类过滤" options={tabOptions} value={filterTab} onChange={handleSelectTab} />
          <div className="mbot-cap-filterbar__search">
            <Input size="sm" value={query} placeholder="搜索能力名称、ID、描述或关联伙伴…" aria-label="搜索能力库" leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} trailing={query ? <Button type="button" variant="ghost" size="xs" iconOnly aria-label="清空能力搜索" onClick={() => setQuery('')}><X size={12} /></Button> : null} onChange={(e) => setQuery(e.target.value)} />
          </div>
        </div>
        {filterTab === 'skill' ? <SkillSourceSubfilterBar sourceFilter={sourceFilter} counts={data.skillSourceCounts} onSelect={setSourceFilter} /> : null}
      </div>
      {filterTab === 'plugins' ? (
        <CapabilitiesPluginsSection query={query} />
      ) : (
        <CapabilitiesGridBody items={data.visible} grouped={filterTab === 'all' && query.trim().length === 0} importingKey={act.importingKey} syncingSkillId={data.syncingSkillId} onInspect={act.setInspectItem} onEdit={act.openEdit} onDelete={act.removeItem} onImportDiscovered={act.openImportDiscovered} onSyncSkillUpdate={act.syncSkillUpdate} />
      )}
      <SkillEditorDialog form={act.skillForm} partners={data.partners} saving={act.saving} onChange={act.setSkillForm} onClose={() => act.setSkillForm(null)} onSubmit={act.onSkillSubmit} />
      <McpEditorDialog form={act.mcpForm} saving={act.saving} onChange={act.setMcpForm} onClose={() => act.setMcpForm(null)} onSubmit={act.onMcpSubmit} />
      <RuntimeCapabilityDialog item={act.inspectItem} importingKey={act.importingKey} onClose={() => act.setInspectItem(null)} onImportDiscoveredSkill={act.openImportDiscovered} />
      <ImportDiscoveredSkillDialog target={act.importTarget} partners={data.partners} busy={act.importingKey !== null} onClose={() => act.setImportTarget(null)} onConfirm={act.confirmImportDiscovered} />
      <ScanImportDialog preview={act.scanPreview} partners={data.partners} busy={act.importing} onClose={() => act.setScanPreview(null)} onConfirm={act.confirmScanImport} />
    </div>
  );
}
