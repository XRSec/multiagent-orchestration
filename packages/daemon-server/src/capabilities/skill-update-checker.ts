/**
 * Purpose: Provenance metadata (.mbot-origin.json), 24h cooldown update checker, and one-click sync for imported skills.
 * Context: Keeps recursive copy-mode imports in .mbot/skills/<id>/ while detecting upstream changes without aggressive scanning.
 * Exports/Usage: Export constants, types, computeSkillDirSha256, origin helpers, checkImportedSkillUpdates, and syncImportedSkillUpdate.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./registry-service.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityRegistryService } from './registry-service.ts';
import type { SelfOwnedSkillSummary } from './types.ts';

export const SKILL_ORIGIN_FILENAME = '.mbot-origin.json';
export const SKILL_UPDATE_STATE_FILENAME = 'skills-update-state.json';
export const SKILL_UPDATE_COOLDOWN_MS = 86_400_000;

const IGNORED_NAMES = new Set(['.git', '.DS_Store', SKILL_ORIGIN_FILENAME]);

export interface SkillOriginMetadata {
  readonly version: 1;
  readonly sourceDir: string;
  readonly source: string;
  readonly importedAt: string;
  readonly sourceDirSha256: string;
  readonly importedLocalSha256: string;
}

export type SkillUpdateStatus =
  | 'up-to-date'
  | 'update-available'
  | 'source-missing'
  | 'local-modified'
  | 'no-origin';

export interface SkillUpdateEntry {
  readonly skillId: string;
  readonly status: SkillUpdateStatus;
  readonly sourceDir?: string;
  readonly source?: string;
  readonly importedAt?: string;
  readonly checkedAt?: string;
}

export interface SkillUpdatesSnapshot {
  readonly lastCheckedAt: string | null;
  readonly cooldownMs: number;
  readonly fromCache: boolean;
  readonly items: Readonly<Record<string, SkillUpdateEntry>>;
}

export interface SkillSyncUpdateResult {
  readonly skill: SelfOwnedSkillSummary;
  readonly entry: SkillUpdateEntry;
  readonly snapshot: SkillUpdatesSnapshot;
}

interface PersistedUpdateState {
  readonly version: 1;
  readonly lastCheckedAt: string | null;
  readonly items: Record<string, SkillUpdateEntry>;
}

interface WalkedFile {
  readonly relPosixPath: string;
  readonly absPath: string;
}

function shouldSkipEntry(name: string): boolean {
  return name.endsWith('.lock') || IGNORED_NAMES.has(name);
}

function walkDirFiles(rootDir: string, currentDir: string, out: WalkedFile[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldSkipEntry(entry.name)) continue;
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkDirFiles(rootDir, absPath, out);
    } else if (entry.isFile()) {
      const relPosixPath = path.relative(rootDir, absPath).split(path.sep).join('/');
      out.push({ relPosixPath, absPath });
    }
  }
}

export function computeSkillDirSha256(dirPath: string): string {
  const files: WalkedFile[] = [];
  walkDirFiles(dirPath, dirPath, files);
  files.sort((a, b) => (a.relPosixPath < b.relPosixPath ? -1 : a.relPosixPath > b.relPosixPath ? 1 : 0));
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.relPosixPath, 'utf8');
    hash.update('\0');
    hash.update(fs.readFileSync(file.absPath));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function writeJsonAtomic(targetPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

export function writeSkillOriginMetadata(
  skillDir: string,
  input: { sourceDir: string; source: string; importedAt?: string },
): SkillOriginMetadata {
  const resolvedSourceDir = path.resolve(input.sourceDir);
  const metadata: SkillOriginMetadata = {
    version: 1,
    sourceDir: resolvedSourceDir,
    source: input.source,
    importedAt: input.importedAt ?? new Date().toISOString(),
    sourceDirSha256: computeSkillDirSha256(resolvedSourceDir),
    importedLocalSha256: computeSkillDirSha256(skillDir),
  };
  writeJsonAtomic(path.join(skillDir, SKILL_ORIGIN_FILENAME), metadata);
  return metadata;
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

export function readSkillOriginMetadata(skillDir: string): SkillOriginMetadata | null {
  const originPath = path.join(skillDir, SKILL_ORIGIN_FILENAME);
  try {
    const raw = JSON.parse(fs.readFileSync(originPath, 'utf8')) as Record<string, unknown>;
    if (raw.version !== 1) return null;
    if (!isNonEmptyString(raw.sourceDir) || !isNonEmptyString(raw.source) || !isNonEmptyString(raw.importedAt)) {
      return null;
    }
    if (!isNonEmptyString(raw.sourceDirSha256) || !isNonEmptyString(raw.importedLocalSha256)) {
      return null;
    }
    return {
      version: 1,
      sourceDir: raw.sourceDir,
      source: raw.source,
      importedAt: raw.importedAt,
      sourceDirSha256: raw.sourceDirSha256,
      importedLocalSha256: raw.importedLocalSha256,
    };
  } catch {
    return null;
  }
}

function isValidSkillSourceDir(sourceDir: string): boolean {
  try {
    return fs.statSync(path.join(sourceDir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

function evaluateSkillUpdate(skillId: string, skillDir: string, checkedAt: string): SkillUpdateEntry {
  const origin = readSkillOriginMetadata(skillDir);
  if (!origin) {
    return { skillId, status: 'no-origin', checkedAt };
  }
  const base = {
    skillId,
    sourceDir: origin.sourceDir,
    source: origin.source,
    importedAt: origin.importedAt,
    checkedAt,
  };
  if (!isValidSkillSourceDir(origin.sourceDir)) {
    return { ...base, status: 'source-missing' };
  }
  const localSha = computeSkillDirSha256(skillDir);
  if (localSha !== origin.importedLocalSha256) {
    return { ...base, status: 'local-modified' };
  }
  const sourceSha = computeSkillDirSha256(origin.sourceDir);
  return { ...base, status: sourceSha !== origin.sourceDirSha256 ? 'update-available' : 'up-to-date' };
}

function readUpdateState(statePath: string): PersistedUpdateState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    if (raw.version !== 1 || !raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) {
      return null;
    }
    const lastCheckedAt = typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null;
    return {
      version: 1,
      lastCheckedAt,
      items: raw.items as Record<string, SkillUpdateEntry>,
    };
  } catch {
    return null;
  }
}

function buildCachedItems(
  skills: readonly SelfOwnedSkillSummary[],
  cachedItems: Readonly<Record<string, SkillUpdateEntry>>,
): Record<string, SkillUpdateEntry> {
  const items: Record<string, SkillUpdateEntry> = {};
  for (const skill of skills) {
    items[skill.id] = cachedItems[skill.id] ?? { skillId: skill.id, status: 'no-origin' };
  }
  return items;
}

export function checkImportedSkillUpdates(
  registry: CapabilityRegistryService,
  opts?: { force?: boolean; now?: number; cooldownMs?: number },
): SkillUpdatesSnapshot {
  const cooldownMs = opts?.cooldownMs ?? SKILL_UPDATE_COOLDOWN_MS;
  const now = opts?.now ?? Date.now();
  const statePath = path.join(registry.mbotDir, SKILL_UPDATE_STATE_FILENAME);
  const skills = registry.listSkills();
  const cached = readUpdateState(statePath);

  if (!opts?.force && cached?.lastCheckedAt) {
    const lastMs = Date.parse(cached.lastCheckedAt);
    if (Number.isFinite(lastMs) && now - lastMs < cooldownMs) {
      return {
        lastCheckedAt: cached.lastCheckedAt,
        cooldownMs,
        fromCache: true,
        items: buildCachedItems(skills, cached.items),
      };
    }
  }

  const checkedAt = new Date(now).toISOString();
  const items: Record<string, SkillUpdateEntry> = {};
  for (const skill of skills) {
    items[skill.id] = evaluateSkillUpdate(skill.id, path.join(registry.skillsDir, skill.id), checkedAt);
  }
  writeJsonAtomic(statePath, { version: 1, lastCheckedAt: checkedAt, items } satisfies PersistedUpdateState);
  return { lastCheckedAt: checkedAt, cooldownMs, fromCache: false, items };
}

export function syncImportedSkillUpdate(
  registry: CapabilityRegistryService,
  skillId: string,
): SkillSyncUpdateResult {
  const existing = registry.getSkill(skillId);
  if (!existing) {
    throw new Error(`Skill not found: ${skillId}`);
  }
  const safeId = existing.id;
  const skillDir = path.join(registry.skillsDir, safeId);
  const origin = readSkillOriginMetadata(skillDir);
  if (!origin) {
    throw new Error(`Invalid sync request for skill "${safeId}": missing ${SKILL_ORIGIN_FILENAME} provenance metadata.`);
  }
  if (!isValidSkillSourceDir(origin.sourceDir)) {
    throw new Error(`Source skill directory not found for "${safeId}": ${origin.sourceDir}`);
  }

  fs.rmSync(skillDir, { recursive: true, force: true });
  const skill = registry.importSkillDir(safeId, origin.sourceDir, { source: origin.source });
  const updatedOrigin = readSkillOriginMetadata(skillDir);
  const nowIso = new Date().toISOString();
  const entry: SkillUpdateEntry = {
    skillId: safeId,
    status: 'up-to-date',
    sourceDir: origin.sourceDir,
    source: origin.source,
    importedAt: updatedOrigin?.importedAt ?? nowIso,
    checkedAt: nowIso,
  };

  const statePath = path.join(registry.mbotDir, SKILL_UPDATE_STATE_FILENAME);
  const cached = readUpdateState(statePath);
  const nextItems = buildCachedItems(registry.listSkills(), cached?.items ?? {});
  nextItems[safeId] = entry;
  const lastCheckedAt = cached?.lastCheckedAt ?? nowIso;
  writeJsonAtomic(statePath, { version: 1, lastCheckedAt, items: nextItems } satisfies PersistedUpdateState);

  return {
    skill,
    entry,
    snapshot: {
      lastCheckedAt,
      cooldownMs: SKILL_UPDATE_COOLDOWN_MS,
      fromCache: false,
      items: nextItems,
    },
  };
}
