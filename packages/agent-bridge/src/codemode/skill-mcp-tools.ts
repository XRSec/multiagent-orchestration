/**
 * Purpose: Skill reading and allowlisted MCP discovery/invocation helpers for codemode tools.* APIs.
 * Context: Extracted from ./tools-api.ts to enforce tolerant load_skill/read_skill inputs, path confinement, and line budgets.
 * Exports/Usage: Export buildSkillAndMcpTools, CodemodeSkillToolInput, CodemodeSkillReadResult, and McpToolDescriptor.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ./http-mcp-client.ts, and ./stdio-mcp-pool.ts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  PartnerRuntimeSnapshot,
  PreparedMcpGatewaySession,
  ResolvedSkillGrant,
  RuntimeMcpBinding,
} from '../contracts.ts';
import type { ExternalSkillSource } from '../compiler/skill-projection-helper.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import { postHttpMcpJsonRpc } from './http-mcp-client.ts';
import { StdioMcpPool } from './stdio-mcp-pool.ts';

export interface McpToolDescriptor {
  server: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CodemodeSkillToolInput {
  id?: string;
  name?: string;
  resourcePath?: string;
}

export interface CodemodeSkillReadResult {
  id: string;
  resourcePath: string;
  skillRoot: string;
  filePath: string;
  content: string;
}

export interface SkillAndMcpToolsOptions {
  partnerId: string;
  workspaceRoot: string;
  skillsRootDir?: string;
  privateSkillsDir?: string;
  resolveSkillRoot?: (skill: ResolvedSkillGrant) => string;
  extraSkills?: () => readonly ExternalSkillSource[];
  snapshot: PartnerRuntimeSnapshot;
  preparedMcp?: PreparedMcpGatewaySession;
  stdioPool?: StdioMcpPool;
  resultBucket?: McpToolResultBucket;
  mcpCallTimeoutMs?: number;
  customMcpInvoker?: (input: {
    binding: RuntimeMcpBinding;
    tool: string;
    args: Record<string, unknown>;
  }) => Promise<unknown>;
  customMcpLister?: (binding: RuntimeMcpBinding) => Promise<McpToolDescriptor[]>;
}

export interface CodemodeSkillAndMcpTools {
  list_skills(input?: Record<string, never>): Promise<{
    skills: Array<{
      id: string;
      description: string;
      pinned: boolean;
      source: 'private' | 'shared';
      contentSha256: string;
    }>;
  }>;
  load_skill(input?: CodemodeSkillToolInput): Promise<CodemodeSkillReadResult>;
  read_skill(input?: CodemodeSkillToolInput): Promise<CodemodeSkillReadResult>;
  search_tools(input?: { query?: string; namespace?: string }): Promise<{
    tools: McpToolDescriptor[];
  }>;
  describe_namespace(input: { namespace: string }): Promise<{
    namespace: string;
    transport: 'http' | 'stdio';
    tools: McpToolDescriptor[];
  }>;
  call_mcp(input: {
    server: string;
    tool: string;
    args?: Record<string, unknown>;
    arguments?: Record<string, unknown>;
  }): Promise<unknown>;
}

const DEFAULT_MCP_CALL_TIMEOUT_MS = 15_000;

function validateSkillId(id: string): string {
  const trimmed = id.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    throw new Error(`Invalid skill id "${id}".`);
  }
  return trimmed;
}

function resolveSkillIdentifier(input?: CodemodeSkillToolInput): string {
  const rawId = typeof input?.id === 'string' && input.id.trim().length > 0 ? input.id : undefined;
  const rawName = typeof input?.name === 'string' && input.name.trim().length > 0 ? input.name : undefined;
  const candidate = rawId ?? rawName;
  if (!candidate) {
    throw new Error('Invalid skill identifier: pass { id: "<skill-id>" } (or { name: "<skill-id>" }).');
  }
  return validateSkillId(candidate);
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveConfinedSkillFile(
  skillRoot: string,
  skillId: string,
  resourcePath?: string,
): Promise<{ safeRelPath: string; skillRoot: string; absPath: string }> {
  const rel = (resourcePath ?? 'SKILL.md').trim() || 'SKILL.md';
  if (path.isAbsolute(rel)) {
    throw new Error(`Skill resourcePath must be relative: "${rel}".`);
  }
  const candidate = path.resolve(skillRoot, rel);
  if (!isWithinDirectory(skillRoot, candidate)) {
    throw new Error(`Skill resourcePath escapes .mbot/skills/${skillId}/: "${rel}".`);
  }
  const realRoot = await fs.realpath(skillRoot);
  const realCandidate = await fs.realpath(candidate);
  if (!isWithinDirectory(realRoot, realCandidate)) {
    throw new Error(`Skill resourcePath symlink escapes .mbot/skills/${skillId}/: "${rel}".`);
  }
  return {
    safeRelPath: path.relative(realRoot, realCandidate).split(path.sep).join('/'),
    skillRoot: realRoot,
    absPath: realCandidate,
  };
}

function mapSingleHttpToolDescriptor(serverName: string, item: unknown): McpToolDescriptor | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  if (typeof rec.name !== 'string') return null;
  return {
    server: serverName,
    name: rec.name,
    ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
    ...(rec.inputSchema && typeof rec.inputSchema === 'object'
      ? { inputSchema: rec.inputSchema as Record<string, unknown> }
      : {}),
  };
}

function mapHttpToolDescriptors(serverName: string, payloadResult: unknown): McpToolDescriptor[] {
  const result = (payloadResult ?? {}) as { tools?: unknown[] };
  if (!Array.isArray(result.tools)) return [];
  return result.tools
    .map((item) => mapSingleHttpToolDescriptor(serverName, item))
    .filter((d): d is McpToolDescriptor => d !== null);
}

async function listToolsFromBinding(
  binding: RuntimeMcpBinding,
  timeoutMs: number,
  stdioPool: StdioMcpPool,
  sessionCache: Map<string, Promise<string | undefined>>,
  customLister?: (binding: RuntimeMcpBinding) => Promise<McpToolDescriptor[]>,
): Promise<McpToolDescriptor[]> {
  if (customLister) return customLister(binding);
  if (binding.effectiveSpec.type === 'stdio') return stdioPool.listTools(binding, timeoutMs);
  const payload = await postHttpMcpJsonRpc(binding, 'tools/list', {}, timeoutMs, sessionCache);
  return mapHttpToolDescriptors(binding.name, payload.result);
}

function requireAllowedBinding(
  partnerId: string,
  allowedServers: Set<string>,
  bindingMap: Map<string, RuntimeMcpBinding>,
  serverName: string,
): RuntimeMcpBinding {
  if (!allowedServers.has(serverName)) {
    throw new Error(`MCP server "${serverName}" is not allowlisted for partner "${partnerId}".`);
  }
  const binding = bindingMap.get(serverName);
  if (!binding) {
    throw new Error(`MCP server "${serverName}" has no active binding in this session.`);
  }
  return binding;
}

function toExtraSkillGrant(ext: ExternalSkillSource): ResolvedSkillGrant {
  return {
    name: ext.id,
    source: ext.source === 'partner' ? 'private' : 'shared',
    sourceDir: ext.sourceDir,
    relativeMountPath: `./skills/${ext.id}`,
    contentSha256: '',
    pinned: false,
    description: ext.description ?? '',
  };
}

function collectEffectiveSkillGrants(
  grantMap: Map<string, ResolvedSkillGrant>,
  extraSkills?: () => readonly ExternalSkillSource[],
): Map<string, ResolvedSkillGrant> {
  const effective = new Map<string, ResolvedSkillGrant>(grantMap);
  for (const ext of extraSkills?.() ?? []) {
    if (!effective.has(ext.id)) effective.set(ext.id, toExtraSkillGrant(ext));
  }
  return effective;
}

function resolveGrantRootDir(
  grant: ResolvedSkillGrant,
  skillId: string,
  skillsRootDir: string,
  privateSkillsDir?: string,
  resolveSkillRoot?: (skill: ResolvedSkillGrant) => string,
): string {
  if (resolveSkillRoot) return path.resolve(resolveSkillRoot(grant));
  if (grant.sourceDir?.trim()) return path.resolve(grant.sourceDir);
  if (grant.source === 'private' && privateSkillsDir) return path.resolve(privateSkillsDir, skillId);
  return path.resolve(skillsRootDir, skillId);
}

function buildSkillTools(
  partnerId: string,
  skillsRootDir: string,
  grantMap: Map<string, ResolvedSkillGrant>,
  privateSkillsDir?: string,
  resolveSkillRoot?: (skill: ResolvedSkillGrant) => string,
  extraSkills?: () => readonly ExternalSkillSource[],
): Pick<CodemodeSkillAndMcpTools, 'list_skills' | 'load_skill' | 'read_skill'> {
  const readSkill = async (input?: CodemodeSkillToolInput): Promise<CodemodeSkillReadResult> => {
    const skillId = resolveSkillIdentifier(input);
    const grant = collectEffectiveSkillGrants(grantMap, extraSkills).get(skillId);
    if (!grant) {
      throw new Error(`Skill "${skillId}" is not granted to partner "${partnerId}".`);
    }
    const rawRoot = resolveGrantRootDir(grant, skillId, skillsRootDir, privateSkillsDir, resolveSkillRoot);
    const { safeRelPath, skillRoot, absPath } = await resolveConfinedSkillFile(
      rawRoot,
      skillId,
      input?.resourcePath,
    );
    const content = await fs.readFile(absPath, 'utf8');
    return { id: skillId, resourcePath: safeRelPath, skillRoot, filePath: absPath, content };
  };
  return {
    async list_skills() {
      const skills = [...collectEffectiveSkillGrants(grantMap, extraSkills).values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((skill) => ({
          id: skill.name,
          description: skill.description ?? '',
          pinned: Boolean(skill.pinned),
          source: skill.source,
          contentSha256: skill.contentSha256,
        }));
      return { skills };
    },
    read_skill: readSkill,
    load_skill: readSkill,
  };
}

function selectTargetBindings(
  allowedServers: Set<string>,
  bindingMap: Map<string, RuntimeMcpBinding>,
  namespace?: string,
): RuntimeMcpBinding[] {
  if (namespace) {
    const binding = allowedServers.has(namespace) ? bindingMap.get(namespace) : undefined;
    return binding ? [binding] : [];
  }
  return [...bindingMap.values()].filter((b) => allowedServers.has(b.name));
}

function buildMcpTools(
  options: SkillAndMcpToolsOptions,
  allowedServers: Set<string>,
  bindingMap: Map<string, RuntimeMcpBinding>,
  timeoutMs: number,
  stdioPool: StdioMcpPool,
): Pick<CodemodeSkillAndMcpTools, 'search_tools' | 'describe_namespace' | 'call_mcp'> {
  const sessionCache = new Map<string, Promise<string | undefined>>();
  const requireBinding = (name: string) =>
    requireAllowedBinding(options.partnerId, allowedServers, bindingMap, name);
  const listTools = (binding: RuntimeMcpBinding) =>
    listToolsFromBinding(binding, timeoutMs, stdioPool, sessionCache, options.customMcpLister);
  return {
    async search_tools(input = {}) {
      const query = input.query?.trim().toLowerCase();
      const targetBindings = selectTargetBindings(allowedServers, bindingMap, input.namespace);
      const allTools: McpToolDescriptor[] = [];
      for (const binding of targetBindings) allTools.push(...(await listTools(binding)));
      const filtered = query
        ? allTools.filter(
            (t) =>
              t.name.toLowerCase().includes(query) ||
              (t.description?.toLowerCase().includes(query) ?? false),
          )
        : allTools;
      return { tools: filtered };
    },
    async describe_namespace(input) {
      const binding = requireBinding(input.namespace);
      return { namespace: binding.name, transport: binding.transport, tools: await listTools(binding) };
    },
    async call_mcp(input) {
      const binding = requireBinding(input.server);
      const args = input.args ?? input.arguments ?? {};
      const result = options.customMcpInvoker
        ? await options.customMcpInvoker({ binding, tool: input.tool, args })
        : binding.effectiveSpec.type === 'stdio'
          ? await stdioPool.callTool(binding, input.tool, args, timeoutMs)
          : (await postHttpMcpJsonRpc(binding, 'tools/call', { name: input.tool, arguments: args }, timeoutMs, sessionCache)).result;
      options.resultBucket?.record({ serverName: binding.name, toolName: input.tool, args, result });
      return result;
    },
  };
}

export function buildSkillAndMcpTools(options: SkillAndMcpToolsOptions): CodemodeSkillAndMcpTools {
  const skillsRootDir = path.resolve(
    options.skillsRootDir ?? path.join(path.resolve(options.workspaceRoot), '.mbot', 'skills'),
  );
  const privateSkillsDir = options.privateSkillsDir ? path.resolve(options.privateSkillsDir) : undefined;
  const grantMap = new Map<string, ResolvedSkillGrant>(
    options.snapshot.resolvedSkills.map((skill) => [skill.name, skill]),
  );
  const bindingMap = new Map<string, RuntimeMcpBinding>(
    (options.preparedMcp?.activeBindings ?? []).map((binding) => [binding.name, binding]),
  );
  const allowedServers = new Set(options.snapshot.resolvedMcpServers.map((s) => s.name));
  const timeoutMs = options.mcpCallTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  const stdioPool = options.stdioPool ?? new StdioMcpPool();
  return {
    ...buildSkillTools(
      options.partnerId,
      skillsRootDir,
      grantMap,
      privateSkillsDir,
      options.resolveSkillRoot,
      options.extraSkills,
    ),
    ...buildMcpTools(options, allowedServers, bindingMap, timeoutMs, stdioPool),
  };
}
