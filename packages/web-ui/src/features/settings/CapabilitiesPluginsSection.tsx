/**
 * Purpose: Track T68 Capabilities Hub「插件」Plugins management view for discovering host plugins and importing Skills/MCP into MBot.
 * Context: Rendered inside CapabilitiesHubSection when the 'plugins' tab is active; supports SSR overrides for deterministic tests.
 * Exports/Usage: Export CapabilitiesPluginsSection, PluginsHubView, resolveDefaultGrantedPartnerIds, filterDiscoveredPlugins.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../api/pluginsClient.ts, ../../store/daemonStore.ts, ./capabilitiesPlugins.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, Info, Layers, Plug, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { Badge, Button, Tooltip, type BadgeTone } from '../../components/ui/index.ts';
import { fetchDiscoveredPlugins, importDiscoveredPlugin } from '../../api/pluginsClient.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  DiscoveredPluginSource,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  ImportPluginInput,
  ImportPluginResult,
  PluginImportStatus,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import { isDefaultPartnerId } from '../partners/partnerEditorModel.ts';
import './capabilitiesPlugins.css';

export interface CapabilitiesPluginsSectionProps {
  readonly query?: string;
  readonly initialSnapshot?: DiscoveredPluginsSnapshot | null;
  readonly partners?: readonly RegisteredPartnerRecord[];
  readonly onImportPlugin?: (input: ImportPluginInput) => Promise<ImportPluginResult>;
  readonly onRefresh?: () => Promise<DiscoveredPluginsSnapshot>;
}

type PluginFeedback = { readonly kind: 'ok' | 'danger'; readonly text: string } | null;

const SOURCE_META: Record<DiscoveredPluginSource, { readonly label: string; readonly tone: BadgeTone }> = {
  antigravity: { label: 'Antigravity', tone: 'thinking' },
  'claude-code': { label: 'Claude Code', tone: 'info' },
  agents: { label: 'Agents', tone: 'neutral' },
};

const IMPORT_STATUS_META: Record<PluginImportStatus, { readonly label: string; readonly tone: BadgeTone }> = {
  not_imported: { label: '未接入', tone: 'outline' },
  partial: { label: '部分接入', tone: 'warn' },
  imported: { label: '已接入', tone: 'ok' },
};

export function resolveDefaultGrantedPartnerIds(partners: readonly RegisteredPartnerRecord[]): string[] {
  return partners
    .filter((p) => !p.guideOnly && (p.partnerId === 'lead-orchestrator' || isDefaultPartnerId(p.partnerId)))
    .map((p) => p.partnerId);
}

export function filterDiscoveredPlugins(
  plugins: readonly DiscoveredPluginSummary[],
  query: string,
): DiscoveredPluginSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...plugins];
  return plugins.filter((p) => {
    const parts = [
      p.id,
      p.name,
      p.displayName ?? '',
      p.description,
      SOURCE_META[p.source].label,
      ...p.skills.map((s) => `${s.id} ${s.name}`),
      ...p.mcpServers.map((m) => m.name),
    ];
    return parts.join(' ').toLowerCase().includes(q);
  });
}

function PartnerGrantPicker({
  partners,
  selectedPartnerIds,
  onTogglePartner,
}: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly selectedPartnerIds: readonly string[];
  readonly onTogglePartner: (partnerId: string) => void;
}) {
  const grantable = partners.filter((p) => !p.guideOnly);
  if (grantable.length === 0) return null;
  const selectedSet = new Set(selectedPartnerIds);
  return (
    <div className="mbot-plugins-grant-bar" data-testid="plugin-partner-grant-picker">
      <span className="mbot-plugins-grant-bar__label">
        <Users size={13} aria-hidden="true" />
        <span>导入后自动授权给伙伴</span>
      </span>
      <div className="mbot-plugins-grant-bar__pills" role="group" aria-label="选择要授权的伙伴">
        {grantable.map((partner) => {
          const active = selectedSet.has(partner.partnerId);
          return (
            <button
              key={partner.partnerId}
              type="button"
              className={`mbot-plugins-partner-pill${active ? ' mbot-plugins-partner-pill--active' : ''}`}
              aria-pressed={active}
              data-testid={`plugin-grant-partner-${partner.partnerId}`}
              onClick={() => onTogglePartner(partner.partnerId)}
            >
              {active ? <Check size={11} aria-hidden="true" /> : null}
              <span>{partner.name || partner.partnerId}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PluginPreviewDetails({ plugin }: { readonly plugin: DiscoveredPluginSummary }) {
  if (plugin.skills.length === 0 && plugin.mcpServers.length === 0) return null;
  return (
    <details className="mbot-plugin-preview">
      <summary className="mbot-plugin-preview__summary">
        展开内容预览（{plugin.skills.length} Skills · {plugin.mcpServers.length} MCP）
      </summary>
      <ul className="mbot-plugin-preview__list">
        {plugin.skills.map((skill) => (
          <li key={`skill:${skill.id}`} className="mbot-plugin-preview__item">
            <span className="mbot-plugin-preview__name">/{skill.id} · {skill.name}</span>
            <Badge tone={skill.alreadyImported ? 'ok' : 'neutral'} size="xs">
              {skill.alreadyImported ? '已导入' : 'Skill'}
            </Badge>
          </li>
        ))}
        {plugin.mcpServers.map((mcp) => (
          <li key={`mcp:${mcp.name}`} className="mbot-plugin-preview__item">
            <span className="mbot-plugin-preview__name">{mcp.name} ({mcp.type})</span>
            <Badge tone={mcp.alreadyImported ? 'ok' : 'info'} size="xs">
              {mcp.alreadyImported ? '已导入' : 'MCP'}
            </Badge>
          </li>
        ))}
      </ul>
    </details>
  );
}

function PluginActionButton({
  plugin,
  importing,
  onImport,
}: {
  readonly plugin: DiscoveredPluginSummary;
  readonly importing: boolean;
  readonly onImport: (plugin: DiscoveredPluginSummary) => void;
}) {
  const hasImportable = plugin.skills.length > 0 || plugin.mcpServers.length > 0;
  if (!hasImportable) {
    return (
      <Button variant="secondary" size="sm" disabled data-testid={`plugin-import-btn-${plugin.id}`}>
        仅宿主规则/Hook
      </Button>
    );
  }
  const isUpdate = plugin.importStatus === 'imported';
  return (
    <Button
      variant={isUpdate ? 'secondary' : 'cta'}
      size="sm"
      loading={importing}
      data-testid={`plugin-import-btn-${plugin.id}`}
      onClick={() => onImport(plugin)}
    >
      {!importing ? (isUpdate ? <RefreshCw size={13} /> : <Download size={13} />) : null}
      <span>{isUpdate ? '同步更新' : '一键接入 MBot'}</span>
    </Button>
  );
}

function PluginCardHeader({ plugin }: { readonly plugin: DiscoveredPluginSummary }) {
  const sourceMeta = SOURCE_META[plugin.source];
  const statusMeta = IMPORT_STATUS_META[plugin.importStatus];
  return (
    <div className="mbot-plugin-card__head">
      <div className="mbot-plugin-card__title-wrap">
        <div className="mbot-plugin-card__icon" aria-hidden="true"><Plug size={15} /></div>
        <div className="mbot-plugin-card__title-meta">
          <div className="mbot-plugin-card__name-row">
            <span className="mbot-plugin-card__name">{plugin.displayName || plugin.name}</span>
            {plugin.version ? <Badge tone="neutral" size="xs" mono>v{plugin.version}</Badge> : null}
          </div>
          <span className="mbot-plugin-card__path" title={plugin.installPath}>{plugin.installPath}</span>
        </div>
      </div>
      <div className="mbot-plugin-card__badges">
        <Badge tone={sourceMeta.tone} size="xs">{sourceMeta.label}</Badge>
        <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
      </div>
    </div>
  );
}

function PluginSummaryCard({
  plugin,
  importing,
  onImport,
}: {
  readonly plugin: DiscoveredPluginSummary;
  readonly importing: boolean;
  readonly onImport: (plugin: DiscoveredPluginSummary) => void;
}) {
  return (
    <article className="mbot-plugin-card" data-testid={`plugin-card-${plugin.id}`}>
      <PluginCardHeader plugin={plugin} />
      <p className="mbot-plugin-card__desc">{plugin.description || '本地宿主插件包，支持将 Skills 与 MCP 工具导入 MBot。'}</p>
      <div className="mbot-plugin-card__inventory">
        <span className="mbot-plugin-inventory-pill">{plugin.skills.length} 个 Skills</span>
        <span className="mbot-plugin-inventory-pill">{plugin.mcpServers.length} 个 MCP</span>
        <span className="mbot-plugin-inventory-pill">{plugin.rules.length} 条 Rules</span>
        <span className="mbot-plugin-inventory-pill">{plugin.hooks.length} 个 Hooks</span>
      </div>
      <div className="mbot-plugin-card__note">
        <Tooltip content="MCP 服务与 Skills 会复制导入 MBot 隔离能力池；宿主 Hooks 与 Rules 保留在原宿主环境运行，不写入 MBot。">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Info size={12} aria-hidden="true" />
            <span>MCP 与 Skills 将导入 MBot 隔离能力池；宿主 Hooks 保留在宿主侧</span>
          </span>
        </Tooltip>
      </div>
      <PluginPreviewDetails plugin={plugin} />
      <div className="mbot-plugin-card__foot">
        <span className="mbot-plugin-card__host-state">
          <ShieldCheck size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} aria-hidden="true" />
          {plugin.enabledInHost ? '宿主已启用' : '宿主未启用'}
        </span>
        <PluginActionButton plugin={plugin} importing={importing} onImport={onImport} />
      </div>
    </article>
  );
}

function PluginsEmptyState({ hasRawPlugins }: { readonly hasRawPlugins: boolean }) {
  if (hasRawPlugins) {
    return (
      <div className="mbot-plugins-empty" data-testid="plugins-search-empty">
        <p className="mbot-plugins-empty__title">未找到匹配的本机插件</p>
        <p className="mbot-plugins-empty__paths">请尝试清空搜索词或点击「重新扫描本机插件」。</p>
      </div>
    );
  }
  return (
    <div className="mbot-plugins-empty" data-testid="plugins-empty-state">
      <p className="mbot-plugins-empty__title">暂未在本机发现可导入的宿主插件</p>
      <p className="mbot-plugins-empty__paths">
        已扫描路径：~/.gemini/config/plugins · ~/.agents/plugins · ~/.claude/plugins
      </p>
    </div>
  );
}

function PluginsToolbar({
  scannedAt,
  loading,
  onRefresh,
}: {
  readonly scannedAt?: string;
  readonly loading: boolean;
  readonly onRefresh: () => void;
}) {
  return (
    <div className="mbot-plugins-toolbar">
      <div className="mbot-plugins-toolbar__info">
        <h3 className="mbot-plugins-toolbar__title">
          <Layers size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} aria-hidden="true" />
          本机插件发现与接入
        </h3>
        <p className="mbot-plugins-toolbar__sub">
          自动发现 Antigravity、Claude Code 与 Agents 本地插件，将 Skills 与 MCP 接入 MBot 隔离能力池。
        </p>
      </div>
      <div className="mbot-plugins-toolbar__meta">
        {scannedAt ? <span className="mbot-plugins-scanned-at">扫描时间 {scannedAt}</span> : null}
        <Button variant="secondary" size="sm" loading={loading} data-testid="plugins-refresh-btn" onClick={onRefresh}>
          {!loading ? <RefreshCw size={13} /> : null}
          <span>重新扫描本机插件</span>
        </Button>
      </div>
    </div>
  );
}

export interface PluginsHubViewProps {
  readonly snapshot: DiscoveredPluginsSnapshot | null;
  readonly loading: boolean;
  readonly importingPluginKey: string | null;
  readonly feedback: PluginFeedback;
  readonly query: string;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly selectedPartnerIds: readonly string[];
  readonly onRefresh: () => void;
  readonly onTogglePartner: (partnerId: string) => void;
  readonly onImport: (plugin: DiscoveredPluginSummary) => void;
}

export function PluginsHubView(props: PluginsHubViewProps) {
  const rawPlugins = props.snapshot?.plugins ?? [];
  const visiblePlugins = useMemo(() => filterDiscoveredPlugins(rawPlugins, props.query), [rawPlugins, props.query]);
  return (
    <div className="mbot-plugins-root" data-testid="capabilities-plugins-section">
      <PluginsToolbar scannedAt={props.snapshot?.scannedAt} loading={props.loading} onRefresh={props.onRefresh} />
      <PartnerGrantPicker partners={props.partners} selectedPartnerIds={props.selectedPartnerIds} onTogglePartner={props.onTogglePartner} />
      {props.feedback ? (
        <div className={`mbot-plugins-banner${props.feedback.kind === 'danger' ? ' mbot-plugins-banner--danger' : ''}`} role="status">
          {props.feedback.text}
        </div>
      ) : null}
      {props.loading && props.snapshot === null ? (
        <div className="mbot-plugins-empty"><p className="mbot-plugins-empty__title">正在扫描本机插件目录…</p></div>
      ) : visiblePlugins.length === 0 ? (
        <PluginsEmptyState hasRawPlugins={rawPlugins.length > 0} />
      ) : (
        <div className="mbot-plugins-grid">
          {visiblePlugins.map((plugin) => {
            const key = `${plugin.source}:${plugin.id}`;
            return <PluginSummaryCard key={key} plugin={plugin} importing={props.importingPluginKey === key} onImport={props.onImport} />;
          })}
        </div>
      )}
    </div>
  );
}

function formatImportFeedback(plugin: DiscoveredPluginSummary, res: ImportPluginResult): string {
  const title = plugin.displayName || plugin.name;
  const parts = [`导入 ${res.importedSkills.length} 个 Skill`, `${res.importedMcpServers.length} 个 MCP`];
  if (res.grantedPartnerIds.length > 0) parts.push(`已授权给 ${res.grantedPartnerIds.length} 位伙伴`);
  return `已接入「${title}」：${parts.join('、')}。`;
}

function buildImportInput(plugin: DiscoveredPluginSummary, selectedPartnerIds: readonly string[]): ImportPluginInput {
  return {
    pluginId: plugin.id,
    source: plugin.source,
    includeSkills: plugin.skills.length > 0,
    includeMcp: plugin.mcpServers.length > 0,
    overwrite: plugin.importStatus === 'imported',
    ...(selectedPartnerIds.length > 0 ? { grantToPartnerIds: selectedPartnerIds } : {}),
  };
}

function usePluginsHubController(props: CapabilitiesPluginsSectionProps) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const storePartners = useDaemonStore((s) => s.partners);
  const partners = props.partners ?? storePartners;
  const [snapshot, setSnapshot] = useState<DiscoveredPluginsSnapshot | null>(props.initialSnapshot ?? null);
  const [loading, setLoading] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<PluginFeedback>(null);
  const [selectedPartnerIds, setSelectedPartnerIds] = useState<string[]>(() => resolveDefaultGrantedPartnerIds(partners));
  const initializedRef = useRef(partners.length > 0);

  useEffect(() => {
    if (initializedRef.current || partners.length === 0) return;
    initializedRef.current = true;
    setSelectedPartnerIds(resolveDefaultGrantedPartnerIds(partners));
  }, [partners]);

  const refreshPlugins = useCallback(async () => {
    setLoading(true);
    try {
      const next = props.onRefresh ? await props.onRefresh() : await fetchDiscoveredPlugins(daemonBaseUrl);
      setSnapshot(next);
    } catch (err) {
      setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '扫描本机插件失败。' });
    } finally {
      setLoading(false);
    }
  }, [daemonBaseUrl, props.onRefresh]);

  useEffect(() => {
    if (props.initialSnapshot === undefined) void refreshPlugins();
  }, [props.initialSnapshot, refreshPlugins]);

  return { daemonBaseUrl, partners, snapshot, loading, importingKey, setImportingKey, feedback, setFeedback, selectedPartnerIds, setSelectedPartnerIds, refreshPlugins };
}

async function runPluginImport(
  plugin: DiscoveredPluginSummary,
  ctl: ReturnType<typeof usePluginsHubController>,
  onImportPlugin?: (input: ImportPluginInput) => Promise<ImportPluginResult>,
): Promise<void> {
  const key = `${plugin.source}:${plugin.id}`;
  ctl.setImportingKey(key);
  ctl.setFeedback(null);
  try {
    const input = buildImportInput(plugin, ctl.selectedPartnerIds);
    const res = onImportPlugin ? await onImportPlugin(input) : await importDiscoveredPlugin(ctl.daemonBaseUrl, input);
    ctl.setFeedback({ kind: 'ok', text: formatImportFeedback(plugin, res) });
    await ctl.refreshPlugins();
    void daemonStore.loadCapabilities().catch(() => undefined);
    if (res.grantedPartnerIds.length > 0 || ctl.selectedPartnerIds.length > 0) {
      void daemonStore.reloadPartners().catch(() => undefined);
    }
  } catch (err) {
    ctl.setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : '接入插件失败。' });
  } finally {
    ctl.setImportingKey(null);
  }
}

export function CapabilitiesPluginsSection(props: CapabilitiesPluginsSectionProps) {
  const ctl = usePluginsHubController(props);
  const togglePartner = (partnerId: string): void => {
    ctl.setSelectedPartnerIds((prev) => (prev.includes(partnerId) ? prev.filter((id) => id !== partnerId) : [...prev, partnerId]));
  };
  return (
    <PluginsHubView
      snapshot={ctl.snapshot}
      loading={ctl.loading}
      importingPluginKey={ctl.importingKey}
      feedback={ctl.feedback}
      query={props.query ?? ''}
      partners={ctl.partners}
      selectedPartnerIds={ctl.selectedPartnerIds}
      onRefresh={() => void ctl.refreshPlugins()}
      onTogglePartner={togglePartner}
      onImport={(plugin) => void runPluginImport(plugin, ctl, props.onImportPlugin)}
    />
  );
}
