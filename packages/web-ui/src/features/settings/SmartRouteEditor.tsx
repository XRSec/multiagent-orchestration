/**
 * Purpose: Cindy-style modal editor for creating, reordering, and deleting Smart Routes (「智能路由」).
 * Context: Opened from SmartRoutesDetailPane when clicking a flow-graph node, route card, or `+ 新建路由`.
 * Exports/Usage: Export SmartRouteEditor from './SmartRouteEditor.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./smartRoutesModel.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Plus, Search, Sparkles, Trash2, X } from 'lucide-react';
import { Badge, Button, Dialog, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type {
  CatalogModelEntry,
  ClaudeProviderProfile,
  EffortLevel,
  HarnessId,
  SmartRouteRecord,
  SmartRouteSource,
} from '../../types/index.ts';
import {
  SMART_ROUTE_PRESETS,
  addRouteSource,
  buildSourceKey,
  buildUpsertSmartRouteInput,
  catalogEntryToRouteSource,
  filterCatalogForRoutePicker,
  formatRouteEffortLabel,
  moveRouteSource,
  removeRouteSource,
  resolveSourceBadgeKind,
  resolveSourceEffortOptions,
  resolveSourceModelLabel,
  resolveSourceProviderLabel,
  updateRouteSourceEffort,
  validateSmartRouteDraft,
  type SmartRoutePreset,
} from './smartRoutesModel.ts';

export interface SmartRouteEditorProps {
  readonly open: boolean;
  readonly editingRoute: SmartRouteRecord | null;
  readonly initialPreset?: SmartRoutePreset | null;
  readonly catalog: readonly CatalogModelEntry[];
  readonly providers: readonly ClaudeProviderProfile[];
  readonly onClose: () => void;
  readonly onSaved: (saved: SmartRouteRecord) => void;
  readonly onDeleted: (routeId: string) => void;
}

function PresetChipsBar({
  currentName,
  onPickPreset,
}: {
  readonly currentName: string;
  readonly onPickPreset: (preset: SmartRoutePreset) => void;
}) {
  return (
    <div className="mbot-sr-presets">
      <span className="mbot-sr-presets__label">推荐预设：</span>
      {SMART_ROUTE_PRESETS.map((preset) => {
        const active = currentName.trim() === preset.name;
        return (
          <button
            key={preset.id}
            type="button"
            className={`mbot-sr-preset-chip${active ? ' mbot-sr-preset-chip--active' : ''}`}
            onClick={() => onPickPreset(preset)}
          >
            <Sparkles size={11} />
            <span>{preset.name}</span>
          </button>
        );
      })}
    </div>
  );
}

function OrderedSourceControls({
  modelLabel,
  index,
  total,
  effortLevel,
  effortOptions,
  busy,
  onMove,
  onRemove,
  onEffortChange,
}: {
  readonly modelLabel: string;
  readonly index: number;
  readonly total: number;
  readonly effortLevel?: EffortLevel;
  readonly effortOptions: readonly EffortLevel[];
  readonly busy: boolean;
  readonly onMove: (index: number, delta: -1 | 1) => void;
  readonly onRemove: (index: number) => void;
  readonly onEffortChange: (index: number, effortLevel?: EffortLevel) => void;
}) {
  return (
    <>
      <select
        className="mbot-sr-effort-select"
        aria-label={`思考等级 ${modelLabel}`}
        title="思考等级"
        value={effortLevel ?? ''}
        disabled={busy}
        onChange={(e) => { const next = e.target.value as EffortLevel | ''; onEffortChange(index, next || undefined); }}
      >
        <option value="">默认</option>
        {effortOptions.map((lvl) => (
          <option key={lvl} value={lvl}>{`${formatRouteEffortLabel(lvl)} (${lvl})`}</option>
        ))}
      </select>
      <div className="mbot-sr-ordered-row__actions">
        <button type="button" className="mbot-sr-icon-btn" aria-label={`上移 ${modelLabel}`} disabled={busy || index === 0} onClick={() => onMove(index, -1)}><ArrowUp size={13} /></button>
        <button type="button" className="mbot-sr-icon-btn" aria-label={`下移 ${modelLabel}`} disabled={busy || index === total - 1} onClick={() => onMove(index, 1)}><ArrowDown size={13} /></button>
        <button type="button" className="mbot-sr-icon-btn mbot-sr-icon-btn--danger" aria-label={`移除 ${modelLabel}`} disabled={busy} onClick={() => onRemove(index)}><X size={13} /></button>
      </div>
    </>
  );
}

function OrderedSourceRow({
  source,
  index,
  total,
  catalog,
  providers,
  busy,
  onMove,
  onRemove,
  onEffortChange,
}: {
  readonly source: SmartRouteSource;
  readonly index: number;
  readonly total: number;
  readonly catalog: readonly CatalogModelEntry[];
  readonly providers: readonly ClaudeProviderProfile[];
  readonly busy: boolean;
  readonly onMove: (index: number, delta: -1 | 1) => void;
  readonly onRemove: (index: number) => void;
  readonly onEffortChange: (index: number, effortLevel?: EffortLevel) => void;
}) {
  const providerLabel = resolveSourceProviderLabel(source, catalog, providers);
  const modelLabel = resolveSourceModelLabel(source, catalog);
  const badgeKind = resolveSourceBadgeKind(source, providerLabel);
  const effortOptions = resolveSourceEffortOptions(source, catalog);
  return (
    <div className="mbot-sr-ordered-row" role="listitem">
      <span className={`mbot-sr-order-num${index === 0 ? ' mbot-sr-order-num--primary' : ''}`}>#{index + 1}</span>
      <span className={`mbot-sr-source-pill mbot-sr-source-pill--${badgeKind}`}>{providerLabel}</span>
      <div className="mbot-sr-ordered-row__text">
        <span className="mbot-sr-ordered-row__model">{modelLabel}</span>
        {modelLabel !== source.modelId ? <code className="mbot-sr-ordered-row__id">{source.modelId}</code> : null}
      </div>
      {index === 0 ? <Badge tone="ok" size="xs">主选</Badge> : <Badge tone="neutral" size="xs">备选</Badge>}
      <OrderedSourceControls
        modelLabel={modelLabel} index={index} total={total}
        effortLevel={source.effortLevel} effortOptions={effortOptions}
        busy={busy} onMove={onMove} onRemove={onRemove} onEffortChange={onEffortChange}
      />
    </div>
  );
}

function CatalogPickerRow({
  entry,
  added,
  busy,
  onAdd,
}: {
  readonly entry: CatalogModelEntry;
  readonly added: boolean;
  readonly busy: boolean;
  readonly onAdd: () => void;
}) {
  const src = catalogEntryToRouteSource(entry);
  const providerLabel = entry.providerName || (entry.engine === 'agy' ? 'Antigravity' : 'Claude Code');
  const badgeKind = resolveSourceBadgeKind(src, providerLabel);
  return (
    <button type="button" className={`mbot-sr-picker-item${added ? ' mbot-sr-picker-item--added' : ''}`} disabled={busy || added} onClick={onAdd}>
      <span className="mbot-sr-picker-item__left">
        <span className={`mbot-sr-source-pill mbot-sr-source-pill--${badgeKind}`}>{providerLabel}</span>
        <span className="mbot-sr-picker-item__name">{entry.name}</span>
        <span className="mbot-sr-picker-item__sep">·</span>
        <code className="mbot-sr-picker-item__id">{entry.id}</code>
      </span>
      <span className="mbot-sr-picker-item__action">
        {added ? <><Check size={12} /><span>已添加</span></> : <><Plus size={12} /><span>添加</span></>}
      </span>
    </button>
  );
}

function CatalogSourcePicker({
  catalog,
  selectedKeys,
  query,
  engineFilter,
  busy,
  onQueryChange,
  onEngineFilterChange,
  onAddEntry,
}: {
  readonly catalog: readonly CatalogModelEntry[];
  readonly selectedKeys: ReadonlySet<string>;
  readonly query: string;
  readonly engineFilter: 'all' | HarnessId;
  readonly busy: boolean;
  readonly onQueryChange: (q: string) => void;
  readonly onEngineFilterChange: (next: 'all' | HarnessId) => void;
  readonly onAddEntry: (entry: CatalogModelEntry) => void;
}) {
  const filtered = useMemo(() => filterCatalogForRoutePicker(catalog, query, engineFilter), [catalog, query, engineFilter]);
  const filters: ReadonlyArray<{ readonly id: 'all' | HarnessId; readonly label: string }> = [
    { id: 'all', label: '全部来源' },
    { id: 'agy', label: 'Antigravity' },
    { id: 'claude-code', label: 'Claude Code' },
  ];
  return (
    <div className="mbot-sr-picker">
      <div className="mbot-sr-picker__head">
        <span className="mbot-sr-section-label">从可用模型中添加来源</span>
        <div className="mbot-sr-picker__filters">
          {filters.map((f) => (
            <button key={f.id} type="button" className={`mbot-sr-filter-chip${engineFilter === f.id ? ' mbot-sr-filter-chip--active' : ''}`} onClick={() => onEngineFilterChange(f.id)}>{f.label}</button>
          ))}
        </div>
      </div>
      <Input size="sm" value={query} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} placeholder="搜索模型名称或供应商（如 Claude / Gemini / CPA）" aria-label="搜索可用模型来源" onChange={(e) => onQueryChange(e.target.value)} />
      {filtered.length === 0 ? (
        <div className="mbot-sr-picker__empty">暂无匹配的可用模型，请先在左侧配置模型供应商或刷新检测。</div>
      ) : (
        <div className="mbot-sr-picker__list" role="list" aria-label="可添加的模型来源">
          {filtered.map((entry) => (
            <CatalogPickerRow key={`${entry.engine}::${entry.providerId ?? ''}::${entry.id}`} entry={entry} added={selectedKeys.has(buildSourceKey(catalogEntryToRouteSource(entry)))} busy={busy} onAdd={() => onAddEntry(entry)} />
          ))}
        </div>
      )}
    </div>
  );
}

function useSmartRouteEditorState(props: SmartRouteEditorProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sources, setSources] = useState<SmartRouteSource[]>([]);
  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState<'all' | HarnessId>('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setName(props.editingRoute?.name ?? props.initialPreset?.name ?? '');
    setDescription(props.editingRoute?.description ?? props.initialPreset?.description ?? '');
    setSources(props.editingRoute ? props.editingRoute.sources.map((s) => ({ ...s })) : []);
    setQuery('');
    setEngineFilter('all');
    setSaving(false);
    setError(null);
  }, [props.open, props.editingRoute, props.initialPreset]);

  const handleSave = async (): Promise<void> => {
    const err = validateSmartRouteDraft(name, sources);
    if (err) { setError(err); return; }
    setSaving(true);
    setError(null);
    try {
      const saved = await daemonStore.upsertSmartRoute(buildUpsertSmartRouteInput(props.editingRoute?.id ?? null, name, description, sources));
      props.onSaved(saved);
    } catch (e) { setError(e instanceof Error ? e.message : '保存智能路由失败。'); }
    finally { setSaving(false); }
  };

  const handleDelete = async (): Promise<void> => {
    if (!props.editingRoute) return;
    setSaving(true);
    setError(null);
    try { await daemonStore.deleteSmartRoute(props.editingRoute.id); props.onDeleted(props.editingRoute.id); }
    catch (e) { setError(e instanceof Error ? e.message : '删除智能路由失败。'); }
    finally { setSaving(false); }
  };

  return { name, setName, description, setDescription, sources, setSources, query, setQuery, engineFilter, setEngineFilter, saving, error, handleSave, handleDelete };
}

export function SmartRouteEditor(props: SmartRouteEditorProps) {
  const s = useSmartRouteEditorState(props);
  const selectedKeys = useMemo(() => new Set(s.sources.map((item) => buildSourceKey(item))), [s.sources]);
  const footer = (
    <div className="mbot-sr-editor-footer">
      <div>{props.editingRoute ? <Button type="button" variant="danger" size="sm" disabled={s.saving} onClick={() => void s.handleDelete()}><Trash2 size={13} /><span>删除路由</span></Button> : null}</div>
      <div className="mbot-sr-editor-footer__right">
        <Button type="button" variant="secondary" size="sm" disabled={s.saving} onClick={props.onClose}>取消</Button>
        <Button type="button" variant="cta" size="sm" loading={s.saving} onClick={() => void s.handleSave()}>保存路由</Button>
      </div>
    </div>
  );

  return (
    <Dialog open={props.open} onClose={() => { if (!s.saving) props.onClose(); }} title={props.editingRoute ? `编辑路由 · ${props.editingRoute.name}` : '新建智能路由'} description="按顺序添加多个来源，MBot 会优先尝试 #1，不可用时自动按顺序回退。" maxWidth="lg" footer={footer}>
      <div className="mbot-sr-editor-body">
        {s.error ? <div className="mbot-eng-feedback mbot-eng-feedback--danger" role="alert">{s.error}</div> : null}
        <div className="mbot-sr-field">
          <label className="mbot-sr-section-label" htmlFor="mbot-sr-name-input">路由名称</label>
          <Input id="mbot-sr-name-input" size="sm" value={s.name} placeholder="例如：伙伴模型、辅助模型" onChange={(e) => s.setName(e.target.value)} />
          <PresetChipsBar currentName={s.name} onPickPreset={(p) => { s.setName(p.name); if (!s.description.trim()) s.setDescription(p.description); }} />
        </div>
        <div className="mbot-sr-field">
          <div className="mbot-sr-field__head"><span className="mbot-sr-section-label">{`已选来源（${s.sources.length} 个 · 按顺序用）`}</span></div>
          {s.sources.length === 0 ? <div className="mbot-sr-ordered-empty">尚未添加来源，请在下方模型目录中点击「添加」。</div> : (
            <div className="mbot-sr-ordered-list" role="list" aria-label="已选来源顺序列表">
              {s.sources.map((src, idx) => <OrderedSourceRow key={buildSourceKey(src)} source={src} index={idx} total={s.sources.length} catalog={props.catalog} providers={props.providers} busy={s.saving} onMove={(i, d) => s.setSources((prev) => moveRouteSource(prev, i, d))} onRemove={(i) => s.setSources((prev) => removeRouteSource(prev, i))} onEffortChange={(i, lvl) => s.setSources((prev) => updateRouteSourceEffort(prev, i, lvl))} />)}
            </div>
          )}
        </div>
        <CatalogSourcePicker catalog={props.catalog} selectedKeys={selectedKeys} query={s.query} engineFilter={s.engineFilter} busy={s.saving} onQueryChange={s.setQuery} onEngineFilterChange={s.setEngineFilter} onAddEntry={(entry) => s.setSources((prev) => addRouteSource(prev, catalogEntryToRouteSource(entry)))} />
      </div>
    </Dialog>
  );
}
