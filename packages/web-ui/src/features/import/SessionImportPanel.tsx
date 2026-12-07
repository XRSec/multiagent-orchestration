/**
 * Purpose: Reusable Session Import scanning, filtering, project-grouping, and batch execution panel for modal and inline SettingsView.
 * Context: Shares 100% of candidate selection, quick single import, batch import, and 1-click conversation open logic.
 * Exports/Usage: Export SessionImportPanel, SessionImportPanelBody, ImportBatchFooterBar, and useSessionImportController.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./importModalModel.ts.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Folder, RefreshCw, Search, X } from 'lucide-react';
import { Button, CountBadge, Input } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord, ImportSessionCandidate } from '../../types/index.ts';
import { ImportCandidateRow } from './ImportCandidateRow.tsx';
import {
  computeImportSourcePills,
  filterModalCandidates,
  groupCandidatesByProject,
  resolveCandidateConversationId,
  type ImportModalSourceFilter,
  type ImportProjectGroup,
  type ImportSourcePillSpec,
} from './importModalModel.ts';
import './importModal.css';

interface ToolbarAndPillsProps {
  query: string;
  sourceFilter: ImportModalSourceFilter;
  sourcePills: readonly ImportSourcePillSpec[];
  scanning: boolean;
  executing: boolean;
  onQueryChange: (q: string) => void;
  onSelectSource: (src: ImportModalSourceFilter) => void;
  onRescan: () => void;
}

interface ProjectGroupSectionProps {
  group: ImportProjectGroup;
  collapsed: boolean;
  selectedKeys: ReadonlySet<string>;
  conversations: readonly ConversationRecord[];
  justImportedByKey: Readonly<Record<string, string>>;
  disabled: boolean;
  onToggleCollapse: (groupKey: string) => void;
  onToggleGroupKeys: (keys: readonly string[], selectAll: boolean) => void;
  onToggleCandidate: (key: string) => void;
  onOpenConversation: (conversationId: string) => void;
  onQuickImportSingle: (candidate: ImportSessionCandidate) => void;
}

export interface ImportBatchFooterBarProps {
  visibleUnimportedCount: number;
  selectedCount: number;
  allVisibleSelected: boolean;
  executing: boolean;
  busy: boolean;
  onToggleSelectAll: () => void;
  onClose?: () => void;
  onExecuteBatch: () => void;
}

function ImportToolbarAndPills(props: ToolbarAndPillsProps) {
  return (
    <>
      <div className="mbot-imp-toolbar">
        <div className="mbot-imp-search">
          <Search size={14} className="mbot-imp-search__icon" aria-hidden="true" />
          <Input
            size="sm"
            className="mbot-imp-search__field"
            value={props.query}
            onChange={(e) => props.onQueryChange(e.target.value)}
            placeholder="搜索标题、短 ID (如 b72a43f6 / 7514d656)、cwd、--agent 或模型…"
            aria-label="搜索外部会话"
          />
          {props.query ? (
            <button type="button" className="mbot-imp-search__clear" aria-label="清空搜索" onClick={() => props.onQueryChange('')}>
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <Button variant="secondary" size="sm" loading={props.scanning} disabled={props.executing} onClick={props.onRescan}>
          <RefreshCw size={13} aria-hidden="true" />
          <span>重新扫描</span>
        </Button>
      </div>
      <div className="mbot-imp-pills" role="tablist" aria-label="会话来源筛选">
        {props.sourcePills.map((pill) => {
          const active = props.sourceFilter === pill.id;
          return (
            <button key={pill.id} type="button" role="tab" aria-selected={active} className={`mbot-imp-pill${active ? ' mbot-imp-pill--active' : ''}`} onClick={() => props.onSelectSource(pill.id)}>
              <span>{pill.label}</span>
              {pill.count > 0 ? <CountBadge count={pill.count} label={`${pill.label} ${pill.count} 项`} /> : <span className="mbot-imp-pill__zero">0</span>}
            </button>
          );
        })}
      </div>
    </>
  );
}

function ProjectGroupSection(props: ProjectGroupSectionProps) {
  const { group } = props;
  const Chevron = props.collapsed ? ChevronRight : ChevronDown;
  const selectable = group.unimportedKeys;
  const allSelected = selectable.length > 0 && selectable.every((k) => props.selectedKeys.has(k));

  return (
    <section className="mbot-imp-group">
      <div className="mbot-imp-group__header">
        {selectable.length > 0 ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={allSelected}
            aria-label={`全选目录 ${group.displayPath} 下未导入会话`}
            disabled={props.disabled}
            className={`mbot-imp-checkbox${allSelected ? ' mbot-imp-checkbox--checked' : ''}`}
            onClick={() => props.onToggleGroupKeys(selectable, !allSelected)}
          >
            {allSelected ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
          </button>
        ) : null}
        <button type="button" className="mbot-imp-group__toggle" aria-expanded={!props.collapsed} onClick={() => props.onToggleCollapse(group.groupKey)}>
          <Chevron size={14} strokeWidth={1.8} className="mbot-imp-group__chevron" aria-hidden="true" />
          <Folder size={14} strokeWidth={1.8} className="mbot-imp-group__folder" aria-hidden="true" />
          <span className="mbot-imp-group__path" title={group.displayPath}>{group.displayPath}</span>
          <span className="mbot-imp-group__count">{group.candidates.length}</span>
        </button>
      </div>
      {!props.collapsed ? (
        <div className="mbot-imp-group__rows">
          {group.candidates.map((cand) => (
            <ImportCandidateRow
              key={cand.key}
              candidate={cand}
              selected={props.selectedKeys.has(cand.key)}
              importedConversationId={resolveCandidateConversationId(cand, props.conversations, props.justImportedByKey)}
              disabled={props.disabled}
              onToggleSelect={props.onToggleCandidate}
              onOpenConversation={props.onOpenConversation}
              onQuickImportSingle={props.onQuickImportSingle}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function ImportBatchFooterBar(props: ImportBatchFooterBarProps) {
  return (
    <div className="mbot-imp-footer">
      <div className="mbot-imp-footer__left">
        <Button variant="secondary" size="sm" disabled={props.visibleUnimportedCount === 0 || props.busy} onClick={props.onToggleSelectAll}>
          {props.allVisibleSelected ? '取消全选' : '全选未导入'}
        </Button>
        <span className="mbot-imp-footer__summary">
          {`已选 ${props.selectedCount} 项 · 当前列表 ${props.visibleUnimportedCount} 项未导入`}
        </span>
      </div>
      <div className="mbot-imp-footer__right">
        {props.onClose ? (
          <Button variant="ghost" size="sm" onClick={props.onClose}>关闭</Button>
        ) : null}
        <Button variant="cta" size="sm" loading={props.executing} disabled={props.selectedCount === 0 || props.busy} onClick={props.onExecuteBatch}>
          {`导入选中 (${props.selectedCount})`}
        </Button>
      </div>
    </div>
  );
}

function pruneJustImportedMap(
  prev: Record<string, string>,
  activeConvIds: ReadonlySet<string>,
): Record<string, string> {
  const entries = Object.entries(prev);
  if (entries.length === 0) return prev;
  const next: Record<string, string> = {};
  let changed = false;
  for (const [k, convId] of entries) {
    if (activeConvIds.has(convId)) next[k] = convId;
    else changed = true;
  }
  return changed ? next : prev;
}

function useImportFilterState(isActive: boolean) {
  const importScan = useDaemonStore((s) => s.importScan);
  const importScanning = useDaemonStore((s) => s.importScanning);
  const importExecuting = useDaemonStore((s) => s.importExecuting);
  const importError = useDaemonStore((s) => s.importError);
  const conversations = useDaemonStore((s) => s.conversations);
  const [sourceFilter, setSourceFilter] = useState<ImportModalSourceFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [justImportedByKey, setJustImportedByKey] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!isActive) return;
    setLocalError(null);
    if (!importScan && !importScanning) void daemonStore.refreshImportScan();
  }, [isActive, importScan, importScanning]);

  const activeConvIds = useMemo(() => new Set(conversations.filter((c) => !c.trashedAt).map((c) => c.id)), [conversations]);
  useEffect(() => {
    setJustImportedByKey((prev) => pruneJustImportedMap(prev, activeConvIds));
  }, [activeConvIds]);

  const allCandidates = importScan?.candidates ?? [];
  const sourcePills = useMemo(() => computeImportSourcePills(allCandidates), [allCandidates]);
  const filtered = useMemo(() => filterModalCandidates(allCandidates, sourceFilter, query), [allCandidates, sourceFilter, query]);
  const groups = useMemo(() => groupCandidatesByProject(filtered, justImportedByKey), [filtered, justImportedByKey]);
  const visibleUnimported = useMemo(() => filtered.filter((c) => !c.alreadyImported && !justImportedByKey[c.key]), [filtered, justImportedByKey]);
  const selectedCandidates = useMemo(() => allCandidates.filter((c) => selectedKeys.has(c.key) && !c.alreadyImported && !justImportedByKey[c.key]), [allCandidates, selectedKeys, justImportedByKey]);
  const toggleGroupKeys = useCallback((keys: readonly string[], selectAll: boolean) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const k of keys) selectAll ? next.add(k) : next.delete(k);
      return next;
    });
  }, []);

  return {
    conversations, importScanning, importExecuting, displayError: localError ?? importError, setLocalError,
    allCandidates, sourceFilter, setSourceFilter, query, setQuery, sourcePills, groups,
    visibleUnimported, selectedCandidates, selectedKeys, collapsedGroups, setCollapsedGroups,
    justImportedByKey, setJustImportedByKey, toggleGroupKeys,
  };
}

export function useSessionImportController(isActive: boolean, onAfterOpen?: () => void) {
  const ctl = useImportFilterState(isActive);

  const executeImport = async (targets: readonly ImportSessionCandidate[]): Promise<void> => {
    if (targets.length === 0) return;
    ctl.setLocalError(null);
    try {
      const ids = await daemonStore.importSessions(targets);
      ctl.setJustImportedByKey((prev) => {
        const next = { ...prev };
        targets.forEach((cand, idx) => { if (ids[idx]) next[cand.key] = ids[idx]; });
        return next;
      });
      ctl.toggleGroupKeys(targets.map((t) => t.key), false);
    } catch (err) {
      ctl.setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const openConv = async (id: string): Promise<void> => {
    ctl.setLocalError(null);
    try {
      daemonStore.setActiveNav('chat');
      await daemonStore.selectConversation(id);
      onAfterOpen?.();
    } catch (err) {
      ctl.setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const busy = ctl.importScanning || ctl.importExecuting;
  const allVisibleSelected = ctl.visibleUnimported.length > 0 && ctl.visibleUnimported.every((c) => ctl.selectedKeys.has(c.key));
  return { ctl, busy, allVisibleSelected, executeImport, openConv };
}

function ImportGroupsList(props: {
  controller: ReturnType<typeof useSessionImportController>;
}) {
  const { ctl, busy, executeImport, openConv } = props.controller;
  if (ctl.importScanning && ctl.allCandidates.length === 0) {
    return <p className="mbot-imp-empty">正在扫描本地会话目录…</p>;
  }
  if (ctl.allCandidates.length === 0) {
    return <p className="mbot-imp-empty">未发现可导入的 Antigravity 或 Claude Code 本地会话。</p>;
  }
  if (ctl.groups.length === 0) {
    return <p className="mbot-imp-empty">没有匹配当前筛选或搜索条件的会话。</p>;
  }
  return (
    <>
      {ctl.groups.map((group) => (
        <ProjectGroupSection
          key={group.groupKey}
          group={group}
          collapsed={ctl.collapsedGroups.has(group.groupKey)}
          selectedKeys={ctl.selectedKeys}
          conversations={ctl.conversations}
          justImportedByKey={ctl.justImportedByKey}
          disabled={busy}
          onToggleCollapse={(key) =>
            ctl.setCollapsedGroups((prev) => {
              const next = new Set(prev);
              next.has(key) ? next.delete(key) : next.add(key);
              return next;
            })
          }
          onToggleGroupKeys={ctl.toggleGroupKeys}
          onToggleCandidate={(key) => ctl.toggleGroupKeys([key], !ctl.selectedKeys.has(key))}
          onOpenConversation={(id) => void openConv(id)}
          onQuickImportSingle={(cand) => void executeImport([cand])}
        />
      ))}
    </>
  );
}

export function SessionImportPanelBody({
  controller,
  inline = false,
}: {
  controller: ReturnType<typeof useSessionImportController>;
  inline?: boolean;
}) {
  const { ctl } = controller;
  return (
    <div className="mbot-imp-modal">
      <ImportToolbarAndPills
        query={ctl.query}
        sourceFilter={ctl.sourceFilter}
        sourcePills={ctl.sourcePills}
        scanning={ctl.importScanning}
        executing={ctl.importExecuting}
        onQueryChange={ctl.setQuery}
        onSelectSource={ctl.setSourceFilter}
        onRescan={() => void daemonStore.refreshImportScan()}
      />
      {ctl.displayError ? <div className="mbot-imp-error" role="alert">{ctl.displayError}</div> : null}
      <div className={inline ? 'mbot-imp-body mbot-imp-body--inline' : 'mbot-imp-body'}>
        <ImportGroupsList controller={controller} />
      </div>
    </div>
  );
}

export interface SessionImportPanelProps {
  onOpenedConversation?: () => void;
}

export function SessionImportPanel({ onOpenedConversation }: SessionImportPanelProps) {
  const controller = useSessionImportController(true, onOpenedConversation);
  const { ctl, busy, allVisibleSelected, executeImport } = controller;

  return (
    <div className="mbot-imp-inline-wrap">
      <SessionImportPanelBody controller={controller} inline />
      <div className="mbot-imp-inline-footer">
        <ImportBatchFooterBar
          visibleUnimportedCount={ctl.visibleUnimported.length}
          selectedCount={ctl.selectedCandidates.length}
          allVisibleSelected={allVisibleSelected}
          executing={ctl.importExecuting}
          busy={busy}
          onToggleSelectAll={() => ctl.toggleGroupKeys(ctl.visibleUnimported.map((c) => c.key), !allVisibleSelected)}
          onExecuteBatch={() => void executeImport(ctl.selectedCandidates)}
        />
      </div>
    </div>
  );
}
