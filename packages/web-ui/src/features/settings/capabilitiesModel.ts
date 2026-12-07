/**
 * Purpose: Pure DOM-free Capability Registry abstraction unifying Workspace Skills, MCP Servers, and Built-in Runtime Capabilities.
 * Context: Powers CapabilitiesHubSection and CapabilitiesHubForms while computing live partner usage badges.
 * Exports/Usage: Export CapabilityKind, CapabilityFilterTab, AbstractCapabilityItem, BUILTIN_RUNTIME_CAPABILITIES, buildAbstractCapabilities, filterAbstractCapabilities, and countCapabilitiesByKind.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import type {
  CapabilitiesSnapshot,
  CapabilityMcpServerRecord,
  CapabilitySkillRecord,
  RegisteredPartnerRecord,
} from '../../types/index.ts';

export type CapabilityKind = 'skill' | 'mcp' | 'runtime';
export type CapabilityFilterTab = 'all' | CapabilityKind;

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
  readonly rawSkill?: CapabilitySkillRecord;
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

export const BUILTIN_RUNTIME_CAPABILITIES: readonly BuiltinRuntimeCapabilitySpec[] = [
  {
    id: 'group-blackboard',
    name: '群组黑板 (Group Blackboard)',
    summary: '跨伙伴共享群组摘要 (SU) 与 LSM-Tree 结构化工作记忆，支持追加、修订与压缩。',
    metaTag: 'Blackboard',
    endpointOrPath: 'mbot-runtime://blackboard',
  },
  {
    id: 'managed-harnesses',
    name: '受管子 Harness 调度 (Broker Managed Harnesses)',
    summary: '通过 SessionRunnerBroker 独立托管子 Claude Code / Antigravity 会话，支持 MBot 重启后断线续连与实时遥测。',
    metaTag: 'Broker',
    endpointOrPath: 'mbot-runtime://managed-harnesses',
  },
  {
    id: 'workspace-files',
    name: '工作区文件读取服务 (Workspace Files)',
    summary: '安全读取工作区源码、SOUL.md 与项目文档，并在全局文件预览器中实时追踪变更。',
    metaTag: 'Workspace',
    endpointOrPath: 'mbot-runtime://workspace-files',
  },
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
): AbstractCapabilityItem {
  const usage = collectPartnerUsage(partners, (p) => partnerUsesSkill(p, skill.id));
  return {
    key: `skill:${skill.id}`,
    id: skill.id,
    kind: 'skill',
    name: skill.name,
    summary: skill.description || '共享工作区技能包 (SKILL.md)',
    source: 'shared',
    metaTag: 'SKILL.md',
    endpointOrPath: `.mbot/skills/${skill.id}/SKILL.md`,
    usedByPartnerIds: usage.ids,
    usedByPartnerNames: usage.names,
    readOnly: false,
    rawSkill: skill,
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
    summary: formatMcpEndpoint(mcp) || `外部 ${mcp.transport} MCP 工具服务`,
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
): AbstractCapabilityItem[] {
  return [
    ...snapshot.skills.map((s) => mapSkillCapability(s, partners)),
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
    const haystack = [
      item.id,
      item.name,
      item.summary,
      item.metaTag,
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
