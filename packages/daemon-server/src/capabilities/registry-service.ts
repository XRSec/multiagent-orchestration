/**
 * Purpose: Self-owned capability pool manager for .mbot/skills/<id>/SKILL.md and .mbot/mcp.json.
 * Context: Provides deterministic SHA-256 hashing, atomic JSON writes, and shared MCP pool projection.
 * Exports/Usage: Export CapabilityRegistryService and parseSkillFrontmatter from './registry-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpServerSpecSchema, type McpServerSpec } from '@multiagent/agent-bridge/contracts';
import type {
  CapabilitySourceId, SelfOwnedMcpConfig, SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail, SelfOwnedSkillSummary, SkillPoolKind,
} from './types.ts';
import {
  deleteBotPoolSkill,
  getBotPoolSkill,
  importDirToBotPool,
  listBotPoolSkills,
  resolveBotSkillsDir,
  upsertBotPoolSkill,
} from './bot-skill-pool.ts';
import { SKILL_ORIGIN_FILENAME, writeSkillOriginMetadata } from './skill-update-checker.ts';

const SAFE_CAPABILITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function assertSafeCapabilityId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_CAPABILITY_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid capability id "${id}". Must match ${SAFE_CAPABILITY_ID_RE.source}.`);
  }
  return trimmed;
}

export function computeContentSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function parseSkillFrontmatter(markdown: string, fallbackId: string): { name: string; description: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: fallbackId, description: '' };
  let name = fallbackId;
  let description = '';
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    if (key === 'name' && val) name = val;
    if (key === 'description' && val) description = val;
  }
  return { name, description };
}

function writeFileAtomic(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function copySkillDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name.endsWith('.lock') ||
      entry.name === '.git' ||
      entry.name === '.DS_Store' ||
      entry.name === SKILL_ORIGIN_FILENAME
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copySkillDirRecursive(srcPath, dstPath);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, stat.mode & 0o777);
    }
  }
}

export class CapabilityRegistryService {
  readonly mbotDir: string;
  readonly skillsDir: string;
  readonly botSkillsDir: string;
  readonly mcpJsonPath: string;

  constructor(mbotDir: string) {
    this.mbotDir = path.resolve(mbotDir);
    this.skillsDir = path.join(this.mbotDir, 'skills');
    this.botSkillsDir = resolveBotSkillsDir(this.mbotDir);
    this.mcpJsonPath = path.join(this.mbotDir, 'mcp.json');
  }

  private buildSkillSummary(id: string, skillMdPath: string, raw: Buffer): SelfOwnedSkillSummary {
    const stat = fs.statSync(skillMdPath);
    const { name, description } = parseSkillFrontmatter(raw.toString('utf8'), id);
    return {
      id,
      name,
      description,
      relativePath: path.join('skills', id, 'SKILL.md'),
      filePath: skillMdPath,
      contentSha256: computeContentSha256(raw),
      updatedAt: stat.mtime.toISOString(),
      pool: 'global',
    };
  }

  listSkills(pool: SkillPoolKind = 'global'): SelfOwnedSkillSummary[] {
    if (pool === 'bot') return listBotPoolSkills(this.mbotDir);
    if (!fs.existsSync(this.skillsDir)) return [];
    const summaries: SelfOwnedSkillSummary[] = [];
    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!SAFE_CAPABILITY_ID_RE.test(entry.name)) continue;
      const skillMdPath = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillMdPath)) continue;
      const raw = fs.readFileSync(skillMdPath);
      summaries.push(this.buildSkillSummary(entry.name, skillMdPath, raw));
    }
    return summaries.sort((a, b) => a.id.localeCompare(b.id));
  }

  getSkill(id: string, options?: { pool?: SkillPoolKind }): SelfOwnedSkillDetail | undefined {
    const safeId = assertSafeCapabilityId(id);
    if (options?.pool === 'bot') return getBotPoolSkill(this.mbotDir, safeId);
    const skillMdPath = path.join(this.skillsDir, safeId, 'SKILL.md');
    if (fs.existsSync(skillMdPath)) {
      const raw = fs.readFileSync(skillMdPath);
      return { ...this.buildSkillSummary(safeId, skillMdPath, raw), content: raw.toString('utf8') };
    }
    if (options?.pool === 'global') return undefined;
    return getBotPoolSkill(this.mbotDir, safeId);
  }

  upsertSkill(id: string, content: string, options?: { pool?: SkillPoolKind }): SelfOwnedSkillSummary {
    const safeId = assertSafeCapabilityId(id);
    if (options?.pool === 'bot') return upsertBotPoolSkill(this.mbotDir, safeId, content);
    const skillMdPath = path.join(this.skillsDir, safeId, 'SKILL.md');
    writeFileAtomic(skillMdPath, content);
    return this.buildSkillSummary(safeId, skillMdPath, Buffer.from(content, 'utf8'));
  }

  importSkillDir(
    id: string,
    sourceDir: string,
    options?: { source?: string; importedAt?: string; pool?: SkillPoolKind },
  ): SelfOwnedSkillSummary {
    const safeId = assertSafeCapabilityId(id);
    if (options?.pool === 'bot') return importDirToBotPool(this.mbotDir, safeId, sourceDir, options);
    const srcSkillMd = path.join(sourceDir, 'SKILL.md');
    if (!fs.existsSync(srcSkillMd)) {
      throw new Error(`Source skill directory "${sourceDir}" is missing SKILL.md.`);
    }
    const dstDir = path.join(this.skillsDir, safeId);
    if (path.resolve(sourceDir) !== path.resolve(dstDir) && fs.existsSync(dstDir)) {
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
    copySkillDirRecursive(sourceDir, dstDir);
    writeSkillOriginMetadata(dstDir, {
      sourceDir,
      source: options?.source ?? 'local',
      importedAt: options?.importedAt,
    });
    const dstSkillMd = path.join(dstDir, 'SKILL.md');
    return this.buildSkillSummary(safeId, dstSkillMd, fs.readFileSync(dstSkillMd));
  }

  deleteSkill(id: string, options?: { pool?: SkillPoolKind }): boolean {
    const safeId = assertSafeCapabilityId(id);
    if (options?.pool === 'bot') return deleteBotPoolSkill(this.mbotDir, safeId);
    const targetDir = path.join(this.skillsDir, safeId);
    if (!fs.existsSync(targetDir)) return false;
    fs.rmSync(targetDir, { recursive: true, force: true });
    return true;
  }

  getMcpConfig(): SelfOwnedMcpConfig {
    if (!fs.existsSync(this.mcpJsonPath)) return { version: 1, servers: {} };
    const parsed = JSON.parse(fs.readFileSync(this.mcpJsonPath, 'utf8')) as Record<string, unknown>;
    const rawServers = (parsed.servers ?? parsed.mcpServers ?? {}) as Record<string, unknown>;
    const servers: Record<string, SelfOwnedMcpServerEntry> = {};
    for (const [rawId, value] of Object.entries(rawServers)) {
      if (!SAFE_CAPABILITY_ID_RE.test(rawId) || !value || typeof value !== 'object') continue;
      const obj = value as Record<string, unknown>;
      const specCandidate = 'spec' in obj ? obj.spec : obj;
      const checked = McpServerSpecSchema.safeParse(specCandidate);
      if (!checked.success) continue;
      servers[rawId] = {
        id: rawId,
        spec: checked.data,
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
        ...(typeof obj.description === 'string' ? { description: obj.description } : {}),
        source: (typeof obj.source === 'string' ? obj.source : 'self') as CapabilitySourceId,
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date(0).toISOString(),
      };
    }
    return { version: 1, servers };
  }

  listMcpServers(): SelfOwnedMcpServerEntry[] {
    return Object.values(this.getMcpConfig().servers).sort((a, b) => a.id.localeCompare(b.id));
  }

  upsertMcpServer(
    id: string,
    spec: McpServerSpec,
    options?: { enabled?: boolean; description?: string; source?: CapabilitySourceId },
  ): SelfOwnedMcpServerEntry {
    const safeId = assertSafeCapabilityId(id);
    const validatedSpec = McpServerSpecSchema.parse(spec);
    const current = this.getMcpConfig();
    const entry: SelfOwnedMcpServerEntry = {
      id: safeId,
      spec: validatedSpec,
      enabled: options?.enabled ?? true,
      ...(options?.description ? { description: options.description } : {}),
      source: options?.source ?? 'self',
      updatedAt: new Date().toISOString(),
    };
    const nextConfig: SelfOwnedMcpConfig = {
      version: 1,
      servers: { ...current.servers, [safeId]: entry },
    };
    writeFileAtomic(this.mcpJsonPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
    return entry;
  }

  deleteMcpServer(id: string): boolean {
    const safeId = assertSafeCapabilityId(id);
    const current = this.getMcpConfig();
    if (!(safeId in current.servers)) return false;
    const nextServers = { ...current.servers };
    delete nextServers[safeId];
    writeFileAtomic(this.mcpJsonPath, `${JSON.stringify({ version: 1, servers: nextServers }, null, 2)}\n`);
    return true;
  }

  getSharedMcpPool(): Record<string, McpServerSpec> {
    const pool: Record<string, McpServerSpec> = {};
    for (const entry of Object.values(this.getMcpConfig().servers)) {
      if (entry.enabled) pool[entry.id] = entry.spec;
    }
    return pool;
  }
}
