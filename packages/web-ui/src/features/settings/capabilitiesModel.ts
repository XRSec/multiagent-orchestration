/**
 * Purpose: Pure DOM-free Capability Registry abstraction unifying Workspace Skills, MCP Servers, and Built-in Runtime Capabilities.
 * Context: Powers CapabilitiesHubSection and CapabilitiesHubForms while computing live partner usage badges.
 * Exports/Usage: Export CapabilityKind, CapabilityFilterTab, CapabilitiesHubTab, AbstractCapabilityItem, BUILTIN_RUNTIME_CAPABILITIES, buildAbstractCapabilities, filterAbstractCapabilities, and countCapabilitiesByKind.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  CapabilitiesSnapshot,
  CapabilityMcpServerRecord,
  CapabilitySkillRecord,
  DiscoveredSkillSource,
  DiscoveredSkillSummary,
  RegisteredPartnerRecord,
  SkillPoolKind,
  SkillUpdateStatus,
  SkillUpdatesSnapshot,
} from '../../types/index.ts';
import { formatSkillSourceBadge } from '../composer/composerSkills.ts';
import { isDefaultPartnerId } from '../partners/partnerEditorModel.ts';

export type CapabilityKind = 'skill' | 'mcp' | 'runtime';
export type CapabilityFilterTab = 'all' | CapabilityKind;
export type CapabilitiesHubTab = CapabilityFilterTab | 'plugins';

export interface AbstractCapabilityItem {
  readonly key: string;
  readonly id: string;
  readonly kind: CapabilityKind;
  readonly name: string;
  readonly summary: string;
  readonly source: 'shared' | 'builtin';
  readonly metaTag: string;
  readonly endpointOrPath?: string;
  readonly usedByPartnerIds: readonly string[];
  readonly usedByPartnerNames: readonly string[];
  readonly readOnly: boolean;
  readonly pool?: SkillPoolKind;
  readonly skillSource?: DiscoveredSkillSource;
  readonly sourceBadge?: string;
  readonly canImport?: boolean;
  readonly imported?: boolean;
  readonly updateStatus?: SkillUpdateStatus;
  readonly rawSkill?: CapabilitySkillRecord;
  readonly rawDiscoveredSkill?: DiscoveredSkillSummary;
  readonly rawMcp?: CapabilityMcpServerRecord;
}

export interface CapabilityFilterParams {
  readonly kind: CapabilityFilterTab;
  readonly query: string;
}

export interface BuiltinRuntimeCapabilitySpec {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly metaTag: string;
  readonly endpointOrPath: string;
}

function createBuiltinRuntimeSpec(
  id: 'group-blackboard' | 'managed-harnesses' | 'workspace-files' | 'mbot-control',
  endpointOrPath: string,
): BuiltinRuntimeCapabilitySpec {
  return {
    id,
    get name() { return i18n.t(`settings:capabilities.model.builtin.${id}.name`); },
    get summary() { return i18n.t(`settings:capabilities.model.builtin.${id}.summary`); },
    get metaTag() { return i18n.t(`settings:capabilities.model.builtin.${id}.metaTag`); },
    endpointOrPath,
  };
}

export const BUILTIN_RUNTIME_CAPABILITIES: readonly BuiltinRuntimeCapabilitySpec[] = [
  createBuiltinRuntimeSpec('group-blackboard', 'mbot-runtime://blackboard'),
  createBuiltinRuntimeSpec('managed-harnesses', 'mbot-runtime://managed-harnesses'),
  createBuiltinRuntimeSpec('workspace-files', 'mbot-runtime://workspace-files'),
  createBuiltinRuntimeSpec('mbot-control', 'mbot-runtime://control'),
];

function partnerUsesSkill(partner: RegisteredPartnerRecord, skillId: string): boolean {
  if (partner.skills.includes(skillId)) return true;
  return Boolean(partner.skillGrants?.[skillId]?.enabled);
}

function partnerUsesRuntime(partner: RegisteredPartnerRecord, runtimeId: string): boolean {
  if (runtimeId === 'group-blackboard') return partner.mainAgent !== false;
  if (runtimeId === 'managed-harnesses') {
    return (partner.delegatesTo?.length ?? 0) > 0 || partner.allowedTools.includes('invoke_subagent');
  }
  if (runtimeId === 'workspace-files') {
    return partner.allowedTools.includes('read_file') || partner.allowedTools.includes('list_dir');
  }
  if (runtimeId === 'mbot-control') {
    return Boolean(partner.mbotControlEnabled ?? isDefaultPartnerId(partner.partnerId));
  }
  return false;
}

function collectPartnerUsage(
  partners: readonly RegisteredPartnerRecord[],
  predicate: (partner: RegisteredPartnerRecord) => boolean,
): { ids: string[]; names: string[] } {
  const ids: string[] = [];
  const names: string[] = [];
  for (const partner of partners) {
    if (predicate(partner)) {
      ids.push(partner.partnerId);
      names.push(partner.name || partner.partnerId);
    }
  }
  return { ids, names };
}

function formatMcpEndpoint(server: CapabilityMcpServerRecord): string {
  if (server.transport === 'http') return server.url ?? '';
  const args = (server.args ?? []).join(' ');
  return `${server.command ?? ''} ${args}`.trim();
}

function mapSkillCapability(
  skill: CapabilitySkillRecord,
  partners: readonly RegisteredPartnerRecord[],
  updateStatus?: SkillUpdateStatus,
  defaultPool: SkillPoolKind = 'global',
): AbstractCapabilityItem {
  const pool: SkillPoolKind = skill.pool === 'bot' ? 'bot' : defaultPool;
  const isBot = pool === 'bot';
  const skillSource: DiscoveredSkillSource = isBot ? 'bot-pool' : 'mbot';
  const usage = collectPartnerUsage(partners, (p) => partnerUsesSkill(p, skill.id));
  return {
    key: isBot ? `skill:bot:${skill.id}` : `skill:${skill.id}`,
    id: skill.id,
    kind: 'skill',
    name: skill.name,
    summary: skill.description || i18n.t(isBot ? 'settings:capabilities.model.botSkillSummary' : 'settings:capabilities.model.globalSkillSummary'),
    source: 'shared',
    pool,
    skillSource,
    sourceBadge: formatSkillSourceBadge(skillSource),
    metaTag: isBot ? i18n.t('settings:capabilities.model.botPoolMetaTag') : 'SKILL.md',
    endpointOrPath: isBot ? `bot-skills/${skill.id}/SKILL.md` : `.mbot/skills/${skill.id}/SKILL.md`,
    usedByPartnerIds: usage.ids,
    usedByPartnerNames: usage.names,
    readOnly: false,
    canImport: false,
    imported: true,
    ...(updateStatus ? { updateStatus } : {}),
    rawSkill: { ...skill, pool },
  };
}

function resolveDiscoveredSkillMeta(skill: DiscoveredSkillSummary): {
  readonly isBuiltinPool: boolean;
  readonly pool: SkillPoolKind | undefined;
  readonly key: string;
} {
  if (skill.source === 'mbot') {
    return { isBuiltinPool: true, pool: skill.pool ?? 'global', key: `skill:${skill.id}` };
  }
  if (skill.source === 'bot-pool') {
    return { isBuiltinPool: true, pool: skill.pool ?? 'bot', key: `skill:bot:${skill.id}` };
  }
  return { isBuiltinPool: false, pool: skill.pool, key: `skill:${skill.source}:${skill.id}:${skill.sourceDir}` };
}

function mapDiscoveredSkillCapability(
  skill: DiscoveredSkillSummary,
  partners: readonly RegisteredPartnerRecord[],
): AbstractCapabilityItem {
  const meta = resolveDiscoveredSkillMeta(skill);
  const badge = formatSkillSourceBadge(skill.source);
  const usage = collectPartnerUsage(partners, (p) => partnerUsesSkill(p, skill.id));
  return {
    key: meta.key,
    id: skill.id,
    kind: 'skill',
    name: skill.name || skill.id,
    summary: skill.description || i18n.t('settings:capabilities.model.discoveredSummary'),
    source: 'shared',
    ...(meta.pool ? { pool: meta.pool } : {}),
    skillSource: skill.source,
    sourceBadge: badge,
    metaTag: i18n.t('settings:capabilities.model.discoveredMetaTag', { badge }),
    endpointOrPath: skill.skillMdPath || skill.sourceDir,
    usedByPartnerIds: usage.ids,
    usedByPartnerNames: usage.names,
    readOnly: !meta.isBuiltinPool,
    canImport: !meta.isBuiltinPool && !skill.imported,
    imported: skill.imported,
    rawDiscoveredSkill: skill,
  };
}

function mapMcpCapability(
  mcp: CapabilityMcpServerRecord,
  partners: readonly RegisteredPartnerRecord[],
): AbstractCapabilityItem {
  const usage = collectPartnerUsage(partners, (p) => p.mcpServers.includes(mcp.name));
  return {
    key: `mcp:${mcp.name}`,
    id: mcp.name,
    kind: 'mcp',
    name: mcp.name,
    summary: formatMcpEndpoint(mcp) || i18n.t('settings:capabilities.model.mcpFallbackSummary', { transport: mcp.transport }),
    source: 'shared',
    metaTag: mcp.transport,
    endpointOrPath: formatMcpEndpoint(mcp),
    usedByPartnerIds: usage.ids,
    usedByPartnerNames: usage.names,
    readOnly: false,
    rawMcp: mcp,
  };
}

function mapRuntimeCapability(
  rt: BuiltinRuntimeCapabilitySpec,
  partners: readonly RegisteredPartnerRecord[],
): AbstractCapabilityItem {
  const usage = collectPartnerUsage(partners, (p) => partnerUsesRuntime(p, rt.id));
  return {
    key: `runtime:${rt.id}`,
    id: rt.id,
    kind: 'runtime',
    name: rt.name,
    summary: rt.summary,
    source: 'builtin',
    metaTag: rt.metaTag,
    endpointOrPath: rt.endpointOrPath,
    usedByPartnerIds: usage.ids,
    usedByPartnerNames: usage.names,
    readOnly: true,
  };
}

export function buildAbstractCapabilities(
  snapshot: CapabilitiesSnapshot,
  partners: readonly RegisteredPartnerRecord[],
  discoveredSkills: readonly DiscoveredSkillSummary[] = [],
  skillUpdates: SkillUpdatesSnapshot | null = null,
): AbstractCapabilityItem[] {
  const globalSkills = snapshot.skills.filter((s) => s.pool !== 'bot');
  const botMap = new Map<string, CapabilitySkillRecord>();
  for (const s of snapshot.skills) if (s.pool === 'bot') botMap.set(s.id, s);
  for (const s of snapshot.botSkills ?? []) botMap.set(s.id, s);
  const botSkills = Array.from(botMap.values());
  const mbotIds = new Set(globalSkills.map((s) => s.id));
  const botPoolIds = new Set(botSkills.map((s) => s.id));
  const extraDiscovered = discoveredSkills
    .filter((d) => !(d.source === 'mbot' && mbotIds.has(d.id)) && !(d.source === 'bot-pool' && botPoolIds.has(d.id)))
    .map((d) => mapDiscoveredSkillCapability(d, partners));
  return [
    ...globalSkills.map((s) => mapSkillCapability(s, partners, skillUpdates?.items[s.id]?.status, 'global')),
    ...botSkills.map((s) => mapSkillCapability(s, partners, skillUpdates?.items[s.id]?.status, 'bot')),
    ...extraDiscovered,
    ...snapshot.mcpServers.map((m) => mapMcpCapability(m, partners)),
    ...BUILTIN_RUNTIME_CAPABILITIES.map((rt) => mapRuntimeCapability(rt, partners)),
  ];
}

export function filterAbstractCapabilities(
  items: readonly AbstractCapabilityItem[],
  filter: CapabilityFilterParams,
): AbstractCapabilityItem[] {
  const cleanQuery = filter.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter.kind !== 'all' && item.kind !== filter.kind) return false;
    if (!cleanQuery) return true;
    const poolTokens = item.pool === 'bot'
      ? i18n.t('settings:capabilities.model.filterBotTokens')
      : item.pool === 'global'
        ? i18n.t('settings:capabilities.model.filterGlobalTokens')
        : '';
    const haystack = [
      item.id,
      item.name,
      item.summary,
      item.metaTag,
      item.sourceBadge ?? '',
      poolTokens,
      item.endpointOrPath ?? '',
      ...item.usedByPartnerNames,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(cleanQuery);
  });
}

export function countCapabilitiesByKind(items: readonly AbstractCapabilityItem[]): Record<CapabilityFilterTab, number> {
  let skill = 0;
  let mcp = 0;
  let runtime = 0;
  for (const item of items) {
    if (item.kind === 'skill') skill += 1;
    else if (item.kind === 'mcp') mcp += 1;
    else runtime += 1;
  }
  return { all: items.length, skill, mcp, runtime };
}
