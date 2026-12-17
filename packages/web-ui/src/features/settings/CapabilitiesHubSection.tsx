/**
 * Purpose: Unified Capabilities Registry Hub managing Skills, MCP Servers, and built-in Runtime capabilities with grouped sections, source sub-filters, and Dialog CRUD.
 * Context: Mounted as the 'capabilities' tab inside SettingsView; tracks live partner usage counts and discovered Gemini/workspace skills.
 * Exports/Usage: Export CapabilitiesHubSection from './CapabilitiesHubSection.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./capabilitiesModel.ts, ./CapabilitiesHubCards.tsx, ./CapabilitiesHubForms.tsx.
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import { Button, Input, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ImportLocalCapabilitiesResult, SkillPoolKind } from '../../types/index.ts';
import {
  buildAbstractCapabilities,
  countCapabilitiesByKind,
  filterAbstractCapabilities,
  type AbstractCapabilityItem,
  type CapabilitiesHubTab,
  type CapabilityFilterTab,
} from './capabilitiesModel.ts';
import {
  CapabilitiesGridBody,
  CapabilitiesHeader,
  SkillSourceSubfilterBar,
  type SkillSourceFilter,
} from './CapabilitiesHubCards.tsx';
import {
  McpEditorDialog,
  RuntimeCapabilityDialog,
  SkillEditorDialog,
  type CapabilityFeedback,
  type McpFormState,
  type SkillFormState,
} from './CapabilitiesHubForms.tsx';
import { ImportDiscoveredSkillDialog, ScanImportDialog } from './CapabilitiesImportDialogs.tsx';
import { CapabilitiesPluginsSection } from './CapabilitiesPluginsSection.tsx';
import './capabilities.css';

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
      setFeedback({ kind: 'ok', text: i18n.t('settings:capabilities.feedback.scanEmpty') });
      return;
    }
    setScanPreview(preview);
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.scanFailed') });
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
    const poolLabel = i18n.t(target.pool === 'bot' ? 'settings:capabilities.feedback.poolBot' : 'settings:capabilities.feedback.poolGlobal');
    setFeedback({
      kind: 'ok',
      text: i18n.t('settings:capabilities.feedback.scanDone', { poolLabel, skills: res.imported.skills.length, mcp: res.imported.mcpServers.length }),
    });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.scanImportFailed') });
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
    setFeedback({ kind: 'ok', text: i18n.t('settings:capabilities.feedback.savedSkill', { name: skillForm.name.trim() }) });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.saveSkillFailed') });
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
    setFeedback({ kind: 'ok', text: i18n.t('settings:capabilities.feedback.savedMcp', { name: mcpForm.name.trim() }) });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.saveMcpFailed') });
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
    setFeedback({ kind: 'ok', text: i18n.t('settings:capabilities.feedback.importedSkill', { name: target.item.name, poolPath }) });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.importSkillFailed') });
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
      text: updateCount > 0
        ? i18n.t('settings:capabilities.feedback.updatesFound', { count: updateCount })
        : i18n.t('settings:capabilities.feedback.updatesUpToDate'),
    });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.checkUpdatesFailed') });
  }
}

async function runSyncSkillUpdate(item: AbstractCapabilityItem, setFeedback: (fb: CapabilityFeedback) => void) {
  setFeedback(null);
  try {
    await daemonStore.syncSkillUpdate(item.id);
    setFeedback({ kind: 'ok', text: i18n.t('settings:capabilities.feedback.syncedSkill', { name: item.name }) });
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('settings:capabilities.feedback.syncSkillFailed') });
  }
}

function buildSkillEditForm(item: AbstractCapabilityItem): SkillFormState | null {
  const raw = item.rawSkill;
  if (!raw) return null;
  return {
    mode: 'edit',
    id: raw.id,
    name: raw.name,
    description: raw.description,
    content: raw.content ?? '',
    pool: item.pool ?? raw.pool ?? 'global',
    partnerId: '',
  };
}

function buildMcpEditForm(item: AbstractCapabilityItem): McpFormState | null {
  const raw = item.rawMcp;
  if (!raw) return null;
  return {
    mode: 'edit',
    name: raw.name,
    transport: raw.transport,
    command: raw.command ?? '',
    argsText: (raw.args ?? []).join(' '),
    url: raw.url ?? '',
  };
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
    if (item.kind === 'skill') { const next = buildSkillEditForm(item); if (next) setSkillForm(next); }
    else if (item.kind === 'mcp') { const next = buildMcpEditForm(item); if (next) setMcpForm(next); }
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

export interface CapabilitiesHubSectionProps {
  readonly initialTab?: CapabilitiesHubTab;
}

export function CapabilitiesHubSection({ initialTab = 'all' }: CapabilitiesHubSectionProps) {
  const { t } = useTranslation('settings');
  const [filterTab, setFilterTab] = useState<CapabilitiesHubTab>(initialTab);
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>('all');
  const [query, setQuery] = useState('');
  const data = useCapabilitiesHubData(filterTab === 'plugins' ? 'all' : filterTab, sourceFilter, query);
  const act = useCapabilitiesHubActions(data.activeCwd);

  const tabOptions: readonly SegmentedOption<CapabilitiesHubTab>[] = [
    { value: 'all', label: t('capabilities.tabs.all', { count: data.counts.all }) },
    { value: 'skill', label: t('capabilities.tabs.skill', { count: data.counts.skill }) },
    { value: 'mcp', label: t('capabilities.tabs.mcp', { count: data.counts.mcp }) },
    { value: 'runtime', label: t('capabilities.tabs.runtime', { count: data.counts.runtime }) },
    { value: 'plugins', label: t('capabilities.tabs.plugins') },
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
          <SegmentedControl size="sm" ariaLabel={t('capabilities.tabs.filterAria')} options={tabOptions} value={filterTab} onChange={handleSelectTab} />
          <div className="mbot-cap-filterbar__search">
            <Input size="sm" value={query} placeholder={t('capabilities.tabs.searchPlaceholder')} aria-label={t('capabilities.tabs.searchAria')} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} trailing={query ? <Button type="button" variant="ghost" size="xs" iconOnly aria-label={t('capabilities.tabs.clearSearchAria')} onClick={() => setQuery('')}><X size={12} /></Button> : null} onChange={(e) => setQuery(e.target.value)} />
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
