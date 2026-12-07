/**
 * Purpose: Unified Capabilities Registry Hub managing Skills, MCP Servers, and built-in Runtime capabilities with search & filter tabs.
 * Context: Mounted as the 'capabilities' tab inside SettingsView ('能力库'); tracks live partner usage counts and Dialog-based CRUD.
 * Exports/Usage: Export CapabilitiesHubSection from './CapabilitiesHubSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./capabilitiesModel.ts, ./CapabilitiesHubForms.tsx.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Search, X } from 'lucide-react';
import { Button, Input, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  buildAbstractCapabilities,
  countCapabilitiesByKind,
  filterAbstractCapabilities,
  type AbstractCapabilityItem,
  type CapabilityFilterTab,
} from './capabilitiesModel.ts';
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
import './capabilities.css';

async function runScanImport(setImporting: (v: boolean) => void, setFeedback: (fb: CapabilityFeedback) => void) {
  setImporting(true);
  setFeedback(null);
  try {
    const preview = await daemonStore.importLocalCapabilities({ dryRun: true });
    const skillIds = preview.scanned.skills.map((s) => s.id);
    const mcpNames = preview.scanned.mcpServers.map((m) => m.name);
    if (skillIds.length === 0 && mcpNames.length === 0) {
      setFeedback({ kind: 'ok', text: '本地扫描完成，未发现可导入的新增 Skill 或 MCP 服务。' });
      return;
    }
    const res = await daemonStore.importLocalCapabilities({ skillIds, mcpNames });
    setFeedback({ kind: 'ok', text: `扫描导入完成：新增 ${res.imported.skills.length} 个技能包、${res.imported.mcpServers.length} 个 MCP 服务。` });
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
  try {
    await daemonStore.saveCapabilitySkill(skillForm.mode, {
      id: skillForm.id.trim(),
      name: skillForm.name.trim(),
      description: skillForm.description.trim(),
      ...(skillForm.content.trim() ? { content: skillForm.content } : {}),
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

function useCapabilitiesHubActions() {
  const [skillForm, setSkillForm] = useState<SkillFormState | null>(null);
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null);
  const [inspectItem, setInspectItem] = useState<AbstractCapabilityItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [feedback, setFeedback] = useState<CapabilityFeedback>(null);

  const openEdit = (item: AbstractCapabilityItem): void => {
    if (item.kind === 'skill' && item.rawSkill) {
      setSkillForm({ mode: 'edit', id: item.rawSkill.id, name: item.rawSkill.name, description: item.rawSkill.description, content: item.rawSkill.content ?? '' });
    } else if (item.kind === 'mcp' && item.rawMcp) {
      setMcpForm({ mode: 'edit', name: item.rawMcp.name, transport: item.rawMcp.transport, command: item.rawMcp.command ?? '', argsText: (item.rawMcp.args ?? []).join(' '), url: item.rawMcp.url ?? '' });
    }
  };

  const removeItem = (item: AbstractCapabilityItem): void => {
    if (item.kind === 'skill') void daemonStore.removeCapabilitySkill(item.id);
    else if (item.kind === 'mcp') void daemonStore.removeCapabilityMcp(item.id);
  };

  return {
    skillForm, setSkillForm, mcpForm, setMcpForm, inspectItem, setInspectItem, saving, importing, feedback, setFeedback,
    onSkillSubmit: (e: FormEvent) => { e.preventDefault(); void submitSkillForm(skillForm, setSaving, setSkillForm, setFeedback); },
    onMcpSubmit: (e: FormEvent) => { e.preventDefault(); void submitMcpForm(mcpForm, setSaving, setMcpForm, setFeedback); },
    openEdit, removeItem,
    scanImport: () => void runScanImport(setImporting, setFeedback),
  };
}

export function CapabilitiesHubSection() {
  const capabilities = useDaemonStore((s) => s.capabilities);
  const partners = useDaemonStore((s) => s.partners);
  const loading = useDaemonStore((s) => s.capabilitiesLoading);
  const [filterTab, setFilterTab] = useState<CapabilityFilterTab>('all');
  const [query, setQuery] = useState('');
  const act = useCapabilitiesHubActions();

  useEffect(() => { void daemonStore.loadCapabilities().catch(() => undefined); }, []);

  const allItems = useMemo(() => buildAbstractCapabilities(capabilities, partners), [capabilities, partners]);
  const counts = useMemo(() => countCapabilitiesByKind(allItems), [allItems]);
  const visible = useMemo(() => filterAbstractCapabilities(allItems, { kind: filterTab, query }), [allItems, filterTab, query]);

  const tabOptions: readonly SegmentedOption<CapabilityFilterTab>[] = [
    { value: 'all', label: `全部 (${counts.all})` },
    { value: 'skill', label: `技能包 Skills (${counts.skill})` },
    { value: 'mcp', label: `外部工具 MCP (${counts.mcp})` },
    { value: 'runtime', label: `受管引擎 Runtime (${counts.runtime})` },
  ];

  return (
    <div className="mbot-cap-section" data-testid="capabilities-hub-section">
      <CapabilitiesHeader loading={loading} importing={act.importing} onRefresh={() => void daemonStore.loadCapabilities()} onScanImport={act.scanImport} onNewSkill={() => act.setSkillForm({ mode: 'create', id: '', name: '', description: '', content: '' })} onNewMcp={() => act.setMcpForm({ mode: 'create', name: '', transport: 'stdio', command: '', argsText: '', url: '' })} />
      {act.feedback ? <div className={`mbot-cap-banner${act.feedback.kind === 'danger' ? ' mbot-cap-banner--danger' : ''}`} role="status">{act.feedback.text}</div> : null}
      <div className="mbot-cap-filterbar">
        <SegmentedControl size="sm" ariaLabel="能力分类过滤" options={tabOptions} value={filterTab} onChange={setFilterTab} />
        <div className="mbot-cap-filterbar__search">
          <Input size="sm" value={query} placeholder="搜索能力名称、ID、描述或关联伙伴…" aria-label="搜索能力库" leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} trailing={query ? <Button type="button" variant="ghost" size="xs" iconOnly aria-label="清空能力搜索" onClick={() => setQuery('')}><X size={12} /></Button> : null} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>
      {visible.length === 0 ? (
        <div className="mbot-cap-empty">未找到匹配的能力条目；可切换分类或新建 Skill / MCP。</div>
      ) : (
        <div className="mbot-cap-grid">
          {visible.map((item) => <AbstractCapabilityCard key={`${item.kind}-${item.id}`} item={item} onInspect={act.setInspectItem} onEdit={act.openEdit} onDelete={act.removeItem} />)}
        </div>
      )}
      <SkillEditorDialog form={act.skillForm} saving={act.saving} onChange={act.setSkillForm} onClose={() => act.setSkillForm(null)} onSubmit={act.onSkillSubmit} />
      <McpEditorDialog form={act.mcpForm} saving={act.saving} onChange={act.setMcpForm} onClose={() => act.setMcpForm(null)} onSubmit={act.onMcpSubmit} />
      <RuntimeCapabilityDialog item={act.inspectItem} onClose={() => act.setInspectItem(null)} />
    </div>
  );
}
