/**
 * Purpose: Lock-free scanner and selective importer for local AI skills and MCP server configurations.
 * Context: Reads ~/.claude, ~/.agents, ~/.config/alma, and ~/.cc-switch/cc-switch.db (via FICLONE snapshot) without touching .lock files.
 * Exports/Usage: Export scanLocalCapabilities and importLocalCapabilities from './local-importer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../imports/sqlite-snapshot.ts, and ./registry-service.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServerSpecSchema, type McpServerSpec } from '@multiagent/agent-bridge/contracts';
import { withReadOnlySqliteSnapshot } from '../imports/sqlite-snapshot.ts';
import {
  assertSafeCapabilityId,
  CapabilityRegistryService,
  computeContentSha256,
  parseSkillFrontmatter,
} from './registry-service.ts';
import {
  decodeSkillArchiveZip,
  discoverSkillProgressiveShards,
  exportSkillDirectoryToArchive,
  SkillArchiveError,
  writeDecodedSkillArchive,
  type DecodedSkillArchive,
  type SkillProgressiveShards,
} from './skill-archive-codec.ts';
import type {
  CapabilityProbePaths,
  CapabilitySourceId,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  LocalCapabilityCandidate,
  SelfOwnedSkillSummary,
  SkillPoolKind,
  SkippedCapabilityItem,
} from './types.ts';

export type SkillSummaryWithShards = SelfOwnedSkillSummary & SkillProgressiveShards;
export type LocalCapabilityCandidateWithShards = LocalCapabilityCandidate & Partial<SkillProgressiveShards>;

export interface ImportSkillArchiveOptions {
  readonly skillId?: string;
  readonly filename?: string;
  readonly overwrite?: boolean;
  readonly pool?: SkillPoolKind;
  readonly source?: string;
  readonly maxFiles?: number;
  readonly maxUncompressedBytes?: number;
}

export interface ExportSkillArchiveResult {
  readonly skillId: string;
  readonly filename: string;
  readonly archive: Buffer;
  readonly shards: SkillProgressiveShards;
  readonly summary: SkillSummaryWithShards;
}

type ExternalSource = Exclude<CapabilitySourceId, 'self'>;

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function resolveProbePaths(paths?: CapabilityProbePaths): Required<CapabilityProbePaths> {
  const home = os.homedir();
  return {
    claudeSkillsDir: paths?.claudeSkillsDir ?? path.join(home, '.claude', 'skills'),
    agentsSkillsDir: paths?.agentsSkillsDir ?? path.join(home, '.agents', 'skills'),
    almaSkillsDir: paths?.almaSkillsDir ?? path.join(home, '.config', 'alma', 'skills'),
    almaMcpJsonPath: paths?.almaMcpJsonPath ?? path.join(home, '.config', 'alma', 'mcp.json'),
    claudeSettingsJsonPath: paths?.claudeSettingsJsonPath ?? path.join(home, '.claude', 'settings.json'),
    ccSwitchDbPath: paths?.ccSwitchDbPath ?? path.join(home, '.cc-switch', 'cc-switch.db'),
  };
}

function normalizeMcpSpec(raw: unknown): McpServerSpec | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const candidate = 'spec' in obj && obj.spec && typeof obj.spec === 'object'
    ? (obj.spec as Record<string, unknown>)
    : obj;
  let normalized: Record<string, unknown> = candidate;
  if (!candidate.type) {
    if (typeof candidate.url === 'string') {
      normalized = { ...candidate, type: 'http' };
    } else if (typeof candidate.command === 'string') {
      normalized = { ...candidate, type: 'stdio' };
    }
  } else if (candidate.type === 'sse' && typeof candidate.url === 'string') {
    normalized = { ...candidate, type: 'http' };
  }
  const parsed = McpServerSpecSchema.safeParse(normalized);
  return parsed.success ? parsed.data : undefined;
}

function scanSkillsDirectory(
  dirPath: string,
  source: ExternalSource,
  ownedHashes: Map<string, string>,
): LocalCapabilityCandidateWithShards[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: LocalCapabilityCandidateWithShards[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.endsWith('.lock') || !SAFE_ID_RE.test(entry.name)) continue;
    const skillDir = path.join(dirPath, entry.name);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) continue;
    const raw = fs.readFileSync(skillMdPath);
    const contentSha256 = computeContentSha256(raw);
    const { name, description } = parseSkillFrontmatter(raw.toString('utf8'), entry.name);
    const ownedHash = ownedHashes.get(entry.name);
    const shards = discoverSkillProgressiveShards(skillDir);
    results.push({
      kind: 'skill',
      id: entry.name,
      source,
      sourcePath: skillMdPath,
      name,
      description,
      contentSha256,
      skillDir,
      alreadyOwned: ownedHash !== undefined,
      conflict: ownedHash !== undefined && ownedHash !== contentSha256,
      ...shards,
    });
  }
  return results;
}

function extractMcpMapCandidates(
  rawMap: unknown,
  source: ExternalSource,
  sourcePath: string,
  ownedSpecs: Map<string, McpServerSpec>,
): LocalCapabilityCandidate[] {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return [];
  const results: LocalCapabilityCandidate[] = [];
  for (const [id, value] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!SAFE_ID_RE.test(id)) continue;
    const spec = normalizeMcpSpec(value);
    if (!spec) continue;
    const owned = ownedSpecs.get(id);
    const conflict = owned !== undefined && JSON.stringify(owned) !== JSON.stringify(spec);
    results.push({
      kind: 'mcp',
      id,
      source,
      sourcePath,
      name: id,
      mcpSpec: spec,
      alreadyOwned: owned !== undefined,
      conflict,
    });
  }
  return results;
}

function scanJsonMcpFile(
  filePath: string,
  source: ExternalSource,
  ownedSpecs: Map<string, McpServerSpec>,
): LocalCapabilityCandidate[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const rawMap = parsed.mcpServers ?? parsed.servers ?? (source === 'alma' ? parsed : undefined);
    return extractMcpMapCandidates(rawMap, source, filePath, ownedSpecs);
  } catch {
    return [];
  }
}

function parseCcSwitchMcpServerRows(
  rows: Array<{ id?: string; name?: string; server_config?: string }>,
): Array<{ id: string; rawSpec: unknown }> {
  const collected: Array<{ id: string; rawSpec: unknown }> = [];
  for (const row of rows) {
    if (!row.server_config) continue;
    try {
      collected.push({ id: row.name || row.id || '', rawSpec: JSON.parse(row.server_config) });
    } catch { /* Ignore malformed JSON row. */ }
  }
  return collected;
}

function parseCcSwitchProviderRows(
  rows: Array<{ settings_config?: string }>,
): Array<{ id: string; rawSpec: unknown }> {
  const collected: Array<{ id: string; rawSpec: unknown }> = [];
  for (const row of rows) {
    if (!row.settings_config) continue;
    try {
      const cfg = JSON.parse(row.settings_config) as Record<string, unknown>;
      const mcpServers = cfg.mcpServers as Record<string, unknown> | undefined;
      if (mcpServers && typeof mcpServers === 'object') {
        for (const [id, spec] of Object.entries(mcpServers)) collected.push({ id, rawSpec: spec });
      }
    } catch { /* Ignore malformed settings_config. */ }
  }
  return collected;
}

function scanCcSwitchDbMcp(
  dbPath: string,
  ownedSpecs: Map<string, McpServerSpec>,
): LocalCapabilityCandidate[] {
  const rows = withReadOnlySqliteSnapshot(dbPath, (db) => {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name?: string }>;
    const tableSet = new Set(tables.map((t) => t.name).filter((n): n is string => Boolean(n)));
    const collected: Array<{ id: string; rawSpec: unknown }> = [];
    if (tableSet.has('mcp_servers')) {
      const mcpRows = db.prepare('SELECT id, name, server_config FROM mcp_servers').all() as Array<{
        id?: string; name?: string; server_config?: string;
      }>;
      collected.push(...parseCcSwitchMcpServerRows(mcpRows));
    }
    if (tableSet.has('providers')) {
      const provRows = db.prepare('SELECT settings_config FROM providers').all() as Array<{
        settings_config?: string;
      }>;
      collected.push(...parseCcSwitchProviderRows(provRows));
    }
    return collected;
  });
  if (!rows) return [];
  const rawMap: Record<string, unknown> = {};
  for (const item of rows) {
    if (item.id && !(item.id in rawMap)) rawMap[item.id] = item.rawSpec;
  }
  return extractMcpMapCandidates(rawMap, 'cc-switch', dbPath, ownedSpecs);
}

export function scanLocalCapabilities(
  registry: CapabilityRegistryService,
  paths?: CapabilityProbePaths,
  pool: SkillPoolKind = 'global',
): LocalCapabilityCandidateWithShards[] {
  const resolved = resolveProbePaths(paths);
  const ownedHashes = new Map(registry.listSkills(pool).map((s) => [s.id, s.contentSha256]));
  const ownedSpecs = new Map(registry.listMcpServers().map((m) => [m.id, m.spec]));
  return [
    ...scanSkillsDirectory(resolved.claudeSkillsDir, 'claude', ownedHashes),
    ...scanSkillsDirectory(resolved.agentsSkillsDir, 'agents', ownedHashes),
    ...scanSkillsDirectory(resolved.almaSkillsDir, 'alma', ownedHashes),
    ...scanJsonMcpFile(resolved.almaMcpJsonPath, 'alma', ownedSpecs),
    ...scanJsonMcpFile(resolved.claudeSettingsJsonPath, 'claude', ownedSpecs),
    ...scanCcSwitchDbMcp(resolved.ccSwitchDbPath, ownedSpecs),
  ];
}

function shouldImportCandidate(
  candidate: LocalCapabilityCandidate,
  input: ImportCapabilitiesInput,
): boolean {
  if (input.candidates && input.candidates.length > 0) {
    return input.candidates.some(
      (c) => c.kind === candidate.kind && c.id === candidate.id && (!c.source || c.source === candidate.source),
    );
  }
  if (candidate.kind === 'skill' && input.skillIds) {
    return input.skillIds.includes(candidate.id);
  }
  if (candidate.kind === 'mcp' && input.mcpIds) {
    return input.mcpIds.includes(candidate.id);
  }
  return !input.skillIds && !input.mcpIds;
}

export function importLocalCapabilities(
  registry: CapabilityRegistryService,
  input: ImportCapabilitiesInput = {},
  paths?: CapabilityProbePaths,
): ImportCapabilitiesResult {
  const targetPool: SkillPoolKind = input.pool ?? 'global';
  const candidates = scanLocalCapabilities(registry, paths, targetPool);
  const importedSkills = [];
  const importedMcpServers: string[] = [];
  const skipped: SkippedCapabilityItem[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of candidates) {
    if (!shouldImportCandidate(candidate, input)) continue;
    const dedupKey = `${candidate.kind}:${candidate.id}`;
    if (seenKeys.has(dedupKey)) {
      skipped.push({ kind: candidate.kind, id: candidate.id, reason: 'duplicate_in_batch' });
      continue;
    }
    if (candidate.alreadyOwned && !input.overwrite) {
      skipped.push({ kind: candidate.kind, id: candidate.id, reason: 'already_owned' });
      continue;
    }
    seenKeys.add(dedupKey);
    if (candidate.kind === 'skill' && candidate.skillDir) {
      const imported = registry.importSkillDir(candidate.id, candidate.skillDir, { source: candidate.source, pool: targetPool });
      const shards = discoverSkillProgressiveShards(path.dirname(imported.filePath));
      importedSkills.push({ ...imported, ...shards });
    } else if (candidate.kind === 'mcp' && candidate.mcpSpec) {
      registry.upsertMcpServer(candidate.id, candidate.mcpSpec, { source: candidate.source });
      importedMcpServers.push(candidate.id);
    }
  }
  return { importedSkills, importedMcpServers, skipped };
}

function slugifySkillIdCandidate(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .replace(/\.{2,}/g, '.');
  return cleaned.slice(0, 120);
}

function resolveArchiveSkillId(
  decoded: DecodedSkillArchive,
  options?: ImportSkillArchiveOptions,
): string {
  if (options?.skillId?.trim()) {
    return assertSafeCapabilityId(options.skillId);
  }
  if (decoded.detectedRootName) {
    if (SAFE_ID_RE.test(decoded.detectedRootName)) return assertSafeCapabilityId(decoded.detectedRootName);
    const slug = slugifySkillIdCandidate(decoded.detectedRootName);
    if (slug && SAFE_ID_RE.test(slug)) return assertSafeCapabilityId(slug);
  }
  if (options?.filename?.trim()) {
    const base = path.posix.basename(options.filename.trim().replace(/\\/g, '/'));
    const stem = base.replace(/\.(?:skill|zip)$/i, '');
    if (SAFE_ID_RE.test(stem)) return assertSafeCapabilityId(stem);
    const slug = slugifySkillIdCandidate(stem);
    if (slug && SAFE_ID_RE.test(slug)) return assertSafeCapabilityId(slug);
  }
  const { name } = parseSkillFrontmatter(decoded.skillMdContent, '');
  if (name && SAFE_ID_RE.test(name)) return assertSafeCapabilityId(name);
  const slug = slugifySkillIdCandidate(name);
  if (slug && SAFE_ID_RE.test(slug)) return assertSafeCapabilityId(slug);
  throw new SkillArchiveError('INVALID_SKILL_ID', 'Unable to resolve a safe skill id from archive or filename.');
}

export function importSkillArchiveToRegistry(
  registry: CapabilityRegistryService,
  archiveBuffer: Buffer,
  options?: ImportSkillArchiveOptions,
): SkillSummaryWithShards {
  const decoded = decodeSkillArchiveZip(archiveBuffer, {
    maxFiles: options?.maxFiles,
    maxUncompressedBytes: options?.maxUncompressedBytes,
  });
  const safeId = resolveArchiveSkillId(decoded, options);
  const targetPool: SkillPoolKind = options?.pool ?? 'global';
  const poolRoot = targetPool === 'bot' ? registry.botSkillsDir : registry.skillsDir;
  const targetDir = path.join(poolRoot, safeId);
  if (fs.existsSync(path.join(targetDir, 'SKILL.md')) && !options?.overwrite) {
    throw new SkillArchiveError('SKILL_ALREADY_EXISTS', `Skill "${safeId}" already exists in ${targetPool} pool.`, 409);
  }
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-skill-archive-'));
  try {
    writeDecodedSkillArchive(decoded, stagingDir);
    const imported = registry.importSkillDir(safeId, stagingDir, {
      source: options?.source ?? 'self',
      pool: targetPool,
    });
    const shards = discoverSkillProgressiveShards(path.dirname(imported.filePath));
    return { ...imported, ...shards };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function exportSkillArchiveFromRegistry(
  registry: CapabilityRegistryService,
  skillId: string,
  options?: { pool?: SkillPoolKind; wrapInRootDir?: boolean },
): ExportSkillArchiveResult {
  const safeId = assertSafeCapabilityId(skillId);
  const skill = registry.getSkill(safeId, options?.pool ? { pool: options.pool } : undefined);
  if (!skill) {
    throw new SkillArchiveError('SKILL_NOT_FOUND', `Skill not found: ${safeId}`, 404);
  }
  const skillDir = path.dirname(skill.filePath);
  const shards = discoverSkillProgressiveShards(skillDir);
  const archive = exportSkillDirectoryToArchive(skillDir, {
    rootDirName: options?.wrapInRootDir === false ? undefined : safeId,
    wrapInRootDir: options?.wrapInRootDir,
  });
  return {
    skillId: safeId,
    filename: `${safeId}.skill`,
    archive,
    shards,
    summary: { ...skill, ...shards },
  };
}
