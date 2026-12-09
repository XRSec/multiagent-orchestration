/**
 * Purpose: Folder-per-Partner source loader, SHA-256 capability snapshot resolver, and drift detector.
 * Context: Enforces Cindy-style allowlist isolation before partner artifacts are compiled for any harness.
 * Exports/Usage: Export loadPartnerSourceBundle, resolvePartnerRuntimeSnapshot, hasRuntimeEpochDrifted, extractCleanSoulBody.
 * Prerequisites: Node >= 22.18.0 and validated schemas from ../contracts.ts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  McpServerSpecSchema,
  PartnerManifestSchema,
  PartnerMcpConfigSchema,
  type HarnessId,
  type McpServerSpec,
  type PartnerManifest,
  type PartnerMcpConfig,
  type PartnerRuntimeSnapshot,
  type PartnerSourceBundle,
  type ResolvedMcpGrant,
  type ResolvedSkillGrant,
} from '../contracts.ts';
import { mapNativeToolsForHarness } from './tool-name-mapper.ts';
import type { ExternalSkillSource } from './skill-projection-helper.ts';

export interface ResolvePartnerRuntimeSnapshotInput {
  bundle: PartnerSourceBundle;
  harness: HarnessId;
  sharedSkillsRootDir?: string;
  externalSkills?: readonly ExternalSkillSource[];
  sharedMcpPool?: Record<string, McpServerSpec>;
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJson(entry);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalJsonSha256(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalizeJson(value)));
}

async function collectSortedFiles(dir: string, rootDir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const stat = await fs.stat(fullPath);
    if (stat.isDirectory()) {
      const nested = await collectSortedFiles(fullPath, rootDir);
      files.push(...nested);
    } else if (stat.isFile()) {
      const relPosix = path.relative(rootDir, fullPath).split(path.sep).join('/');
      files.push(relPosix);
    }
  }
  return files.sort();
}

async function hashDirectoryRecursive(rootDir: string): Promise<string> {
  const relFiles = await collectSortedFiles(rootDir, rootDir);
  const hash = crypto.createHash('sha256');
  for (const relPosix of relFiles) {
    const absFile = path.join(rootDir, ...relPosix.split('/'));
    const bytes = await fs.readFile(absFile);
    hash.update(relPosix);
    hash.update('\0');
    hash.update(String(bytes.byteLength));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function isExistingDir(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export function extractCleanSoulBody(raw: string, sourceLabel = 'SOUL.md'): string {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let body = withoutBom;
  if (/^---\r?\n/.test(withoutBom)) {
    const match = withoutBom.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
    if (!match) {
      throw new Error(`${sourceLabel} contains an unclosed YAML frontmatter fence.`);
    }
    body = withoutBom.slice(match[0].length).replace(/^(?:\r?\n)+/, '');
  }
  if (body.trim().length === 0) {
    throw new Error(`${sourceLabel} must not be empty.`);
  }
  return body;
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, 'utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${detail}`);
  }
}

async function loadOptionalMcpConfig(partnerDir: string): Promise<PartnerMcpConfig> {
  const mcpPath = path.join(partnerDir, 'mcp.json');
  if (!(await isExistingFile(mcpPath))) {
    return { servers: {} };
  }
  const parsed = await readJsonFile(mcpPath);
  return PartnerMcpConfigSchema.parse(parsed);
}

async function scanPrivateSkillDirs(partnerDir: string): Promise<Record<string, string>> {
  const skillsDir = path.join(partnerDir, 'skills');
  if (!(await isExistingDir(skillsDir))) {
    return {};
  }
  const entries = await fs.readdir(skillsDir, { withFileTypes: true });
  const result: Record<string, string> = {};
  for (const entry of entries) {
    const candidateDir = path.join(skillsDir, entry.name);
    const skillMdPath = path.join(candidateDir, 'SKILL.md');
    if ((await isExistingDir(candidateDir)) && (await isExistingFile(skillMdPath))) {
      result[entry.name] = candidateDir;
    }
  }
  return result;
}

export async function loadPartnerSourceBundle(
  partnerDir: string,
): Promise<PartnerSourceBundle> {
  const absPartnerDir = path.resolve(partnerDir);
  if (!(await isExistingDir(absPartnerDir))) {
    throw new Error(`Partner directory does not exist: ${absPartnerDir}`);
  }

  const manifestPath = path.join(absPartnerDir, 'manifest.json');
  const rawManifest = await readJsonFile(manifestPath);
  const manifest = PartnerManifestSchema.parse(rawManifest);

  const dirBase = path.basename(absPartnerDir);
  if (dirBase !== manifest.id) {
    throw new Error(
      `Partner directory basename "${dirBase}" does not match manifest.id "${manifest.id}".`,
    );
  }

  const soulPath = path.join(absPartnerDir, 'SOUL.md');
  const rawSoul = await fs.readFile(soulPath, 'utf8');
  const soulMarkdown = extractCleanSoulBody(rawSoul, soulPath);
  const mcpConfig = await loadOptionalMcpConfig(absPartnerDir);
  const privateSkillDirs = await scanPrivateSkillDirs(absPartnerDir);

  return {
    partnerDir: absPartnerDir,
    manifest,
    soulMarkdown,
    mcpConfig,
    privateSkillDirs,
  };
}

function parseSkillEntry(entry: string): { skillName: string; forceShared: boolean } {
  const forceShared = entry.startsWith('shared:');
  const skillName = forceShared ? entry.slice('shared:'.length) : entry;
  if (
    skillName.length === 0 ||
    skillName.includes('/') ||
    skillName.includes('\\') ||
    skillName.includes('..')
  ) {
    throw new Error(`Invalid allowlisted skill identifier "${entry}".`);
  }
  return { skillName, forceShared };
}

function extractSkillDescription(rawSkillMd: string): string {
  const withoutBom = rawSkillMd.charCodeAt(0) === 0xfeff ? rawSkillMd.slice(1) : rawSkillMd;
  const fmMatch = withoutBom.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
    if (descMatch) {
      const rawVal = descMatch[1].trim();
      const unquoted = rawVal.replace(/^["']|["']$/g, '').trim();
      if (unquoted.length > 0) return unquoted.replace(/\s+/g, ' ').slice(0, 160);
    }
  }
  const body = fmMatch ? withoutBom.slice(fmMatch[0].length) : withoutBom;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.replace(/^#+\s*/, '').trim();
    if (trimmed.length > 0) {
      return trimmed.replace(/\s+/g, ' ').slice(0, 160);
    }
  }
  return 'No description';
}

async function resolveSkillLocation(
  skillName: string,
  forceShared: boolean,
  bundle: PartnerSourceBundle,
  sharedSkillsRootDir?: string,
  externalSkillMap?: ReadonlyMap<string, ExternalSkillSource>,
): Promise<{
  source: 'private' | 'shared';
  sourceDir: string;
  skillMdPath: string;
  fallbackDescription?: string;
} | null> {
  if (!forceShared && bundle.privateSkillDirs[skillName]) {
    const dir = bundle.privateSkillDirs[skillName];
    const md = path.join(dir, 'SKILL.md');
    if (await isExistingFile(md)) return { source: 'private', sourceDir: dir, skillMdPath: md };
  }
  if (sharedSkillsRootDir) {
    const candidate = path.join(path.resolve(sharedSkillsRootDir), skillName);
    const md = path.join(candidate, 'SKILL.md');
    if ((await isExistingDir(candidate)) && (await isExistingFile(md))) {
      return { source: 'shared', sourceDir: candidate, skillMdPath: md };
    }
  }
  const ext = externalSkillMap?.get(skillName);
  if (ext) {
    const md = ext.skillMdPath || path.join(ext.sourceDir, 'SKILL.md');
    if ((await isExistingDir(ext.sourceDir)) && (await isExistingFile(md))) {
      return { source: 'shared', sourceDir: ext.sourceDir, skillMdPath: md, fallbackDescription: ext.description };
    }
  }
  return null;
}

async function resolveSingleSkill(
  entry: string,
  bundle: PartnerSourceBundle,
  sharedSkillsRootDir?: string,
  pinned = false,
  externalSkillMap?: ReadonlyMap<string, ExternalSkillSource>,
): Promise<ResolvedSkillGrant> {
  const { skillName, forceShared } = parseSkillEntry(entry);
  const location = await resolveSkillLocation(
    skillName,
    forceShared,
    bundle,
    sharedSkillsRootDir,
    externalSkillMap,
  );
  if (!location) {
    throw new Error(
      `Allowlisted skill "${entry}" for partner "${bundle.manifest.id}" not found or missing SKILL.md.`,
    );
  }

  const rawSkillMd = await fs.readFile(location.skillMdPath, 'utf8');
  const parsedDesc = extractSkillDescription(rawSkillMd);
  const description =
    parsedDesc === 'No description' && location.fallbackDescription?.trim()
      ? location.fallbackDescription.trim()
      : parsedDesc;
  return {
    name: skillName,
    source: location.source,
    sourceDir: location.sourceDir,
    relativeMountPath: `./skills/${bundle.manifest.id}/${skillName}`,
    contentSha256: await hashDirectoryRecursive(location.sourceDir),
    pinned,
    description,
  };
}

function buildExternalSkillMap(
  externalSkills?: readonly ExternalSkillSource[],
): ReadonlyMap<string, ExternalSkillSource> | undefined {
  if (!externalSkills || externalSkills.length === 0) return undefined;
  const map = new Map<string, ExternalSkillSource>();
  for (const ext of externalSkills) {
    if (!map.has(ext.id)) map.set(ext.id, ext);
  }
  return map;
}

async function resolveSkillGrants(
  bundle: PartnerSourceBundle,
  sharedSkillsRootDir?: string,
  externalSkills?: readonly ExternalSkillSource[],
): Promise<ResolvedSkillGrant[]> {
  const effectivePolicies = new Map<string, { enabled: boolean; pinned: boolean }>();
  const seenRaw = new Set<string>();
  for (const entry of bundle.manifest.skills) {
    const { skillName } = parseSkillEntry(entry);
    if (seenRaw.has(skillName)) {
      throw new Error(
        `Duplicate allowlisted skill "${skillName}" in partner "${bundle.manifest.id}".`,
      );
    }
    seenRaw.add(skillName);
    effectivePolicies.set(entry, { enabled: true, pinned: false });
  }

  if (bundle.manifest.skillGrants) {
    for (const [entry, policy] of Object.entries(bundle.manifest.skillGrants)) {
      effectivePolicies.set(entry, {
        enabled: policy.enabled,
        pinned: Boolean(policy.pinned),
      });
    }
  }

  const externalMap = buildExternalSkillMap(externalSkills);
  const grants: ResolvedSkillGrant[] = [];
  const seenResolved = new Set<string>();
  for (const [entry, policy] of effectivePolicies.entries()) {
    if (!policy.enabled) continue;
    const grant = await resolveSingleSkill(
      entry,
      bundle,
      sharedSkillsRootDir,
      policy.pinned,
      externalMap,
    );
    if (seenResolved.has(grant.name)) {
      throw new Error(
        `Duplicate allowlisted skill "${grant.name}" in partner "${bundle.manifest.id}".`,
      );
    }
    seenResolved.add(grant.name);
    grants.push(grant);
  }
  return grants;
}

function resolveMcpGrants(
  bundle: PartnerSourceBundle,
  sharedMcpPool?: Record<string, McpServerSpec>,
): ResolvedMcpGrant[] {
  const grants: ResolvedMcpGrant[] = [];
  const seen = new Set<string>();
  for (const serverName of bundle.manifest.mcpServers) {
    if (seen.has(serverName)) {
      throw new Error(
        `Duplicate allowlisted MCP server "${serverName}" in partner "${bundle.manifest.id}".`,
      );
    }
    seen.add(serverName);

    const privateSpec = bundle.mcpConfig.servers[serverName];
    const sharedSpec = sharedMcpPool?.[serverName];
    const rawSpec = privateSpec ?? sharedSpec;
    if (!rawSpec) {
      throw new Error(
        `Allowlisted MCP server "${serverName}" for partner "${bundle.manifest.id}" is not defined in mcp.json or sharedMcpPool.`,
      );
    }

    const spec = McpServerSpecSchema.parse(rawSpec);
    grants.push({
      name: serverName,
      source: privateSpec ? 'private' : 'shared',
      transport: spec.type,
      spec,
      configSha256: canonicalJsonSha256(spec),
    });
  }
  return grants;
}

function computeRuntimeEpochSha256(input: {
  manifest: PartnerManifest;
  harness: HarnessId;
  soulSha256: string;
  allowedNativeTools: string[];
  resolvedSkills: ResolvedSkillGrant[];
  resolvedMcpServers: ResolvedMcpGrant[];
}): string {
  return canonicalJsonSha256({
    partnerId: input.manifest.id,
    harness: input.harness,
    modelTier: input.manifest.modelTier,
    harnessModels: input.manifest.harnessModels ?? null,
    mainAgent: input.manifest.mainAgent,
    subagent: input.manifest.subagent,
    inheritCustomizations: input.manifest.inheritCustomizations,
    soulSha256: input.soulSha256,
    allowedNativeTools: input.allowedNativeTools,
    resolvedSkills: input.resolvedSkills.map((skill) => ({
      name: skill.name,
      source: skill.source,
      relativeMountPath: skill.relativeMountPath,
      contentSha256: skill.contentSha256,
      pinned: Boolean(skill.pinned),
    })),
    resolvedMcpServers: input.resolvedMcpServers.map((mcp) => ({
      name: mcp.name,
      source: mcp.source,
      transport: mcp.transport,
      configSha256: mcp.configSha256,
    })),
  });
}

export async function resolvePartnerRuntimeSnapshot(
  input: ResolvePartnerRuntimeSnapshotInput,
): Promise<PartnerRuntimeSnapshot> {
  const { bundle, harness } = input;
  const { manifest } = bundle;
  if (manifest.skillMode !== 'allowlist' || manifest.mcpMode !== 'allowlist') {
    throw new Error(`Partner "${manifest.id}" must enforce allowlist mode for skills and mcpServers.`);
  }

  const resolvedSkills = await resolveSkillGrants(
    bundle,
    input.sharedSkillsRootDir,
    input.externalSkills,
  );
  const allowedNativeTools = mapNativeToolsForHarness(manifest.nativeTools, harness, {
    hasGrantedSkills: resolvedSkills.length > 0,
  });
  const resolvedMcpServers = resolveMcpGrants(bundle, input.sharedMcpPool);
  const soulSha256 = sha256Hex(bundle.soulMarkdown);
  const runtimeEpochSha256 = computeRuntimeEpochSha256({
    manifest,
    harness,
    soulSha256,
    allowedNativeTools,
    resolvedSkills,
    resolvedMcpServers,
  });

  return {
    partnerId: manifest.id,
    harness,
    soulSha256,
    allowedNativeTools,
    resolvedSkills,
    resolvedMcpServers,
    runtimeEpochSha256,
    createdAt: new Date().toISOString(),
  };
}

export function hasRuntimeEpochDrifted(
  previous: PartnerRuntimeSnapshot,
  current: PartnerRuntimeSnapshot,
): boolean {
  return previous.runtimeEpochSha256 !== current.runtimeEpochSha256;
}
