/**
 * Purpose: Bot Shared Pool (<stateDir>/bot-skills) manager, partner symlink lifecycle, startup migration, and bundled seeding.
 * Context: Keeps Bot-only skills isolated from Global skills (<stateDir>/skills) while linking enabled skills into partners.
 * Exports/Usage: Export bot-skill CRUD, syncPartnerBotSkillSymlinks, migrateLegacyPartnerPrivateSkillsToBotPool, and seedBundledBotSkills.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./types.ts, and ./skill-update-checker.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoverSkillProgressiveShards,
  exportSkillDirectoryToArchive,
  type SkillProgressiveShards,
} from './skill-archive-codec.ts';
import { SKILL_ORIGIN_FILENAME, writeSkillOriginMetadata } from './skill-update-checker.ts';
import type { SelfOwnedSkillDetail, SelfOwnedSkillSummary } from './types.ts';

export type BotPoolSkillSummary = SelfOwnedSkillSummary & SkillProgressiveShards;
export type BotPoolSkillDetail = SelfOwnedSkillDetail & SkillProgressiveShards;

export const DEFAULT_BUNDLED_BOT_SKILLS_DIR = fileURLToPath(new URL('../../bundled-bot-skills', import.meta.url));
const SAFE_SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertSafeBotSkillId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_SKILL_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid capability id "${id}". Must match ${SAFE_SKILL_ID_RE.source}.`);
  }
  return trimmed;
}

function safeRealpathSync(targetPath: string): string | undefined {
  try { return fs.realpathSync(targetPath); } catch { return undefined; }
}

function isWithinDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseFrontmatter(markdown: string, fallbackId: string): { name: string; description: string } {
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

function copyDirPreservingMode(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.endsWith('.lock') || entry.name === '.git' || entry.name === '.DS_Store' || entry.name === SKILL_ORIGIN_FILENAME) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) copyDirPreservingMode(srcPath, dstPath);
    else if (stat.isFile()) { fs.copyFileSync(srcPath, dstPath); fs.chmodSync(dstPath, stat.mode & 0o777); }
  }
}

function buildBotSkillSummary(id: string, skillMdPath: string, raw: Buffer): BotPoolSkillSummary {
  const stat = fs.statSync(skillMdPath);
  const { name, description } = parseFrontmatter(raw.toString('utf8'), id);
  const shards = discoverSkillProgressiveShards(path.dirname(skillMdPath));
  return {
    id, name, description,
    relativePath: path.join('bot-skills', id, 'SKILL.md'),
    filePath: skillMdPath,
    contentSha256: createHash('sha256').update(raw).digest('hex'),
    updatedAt: stat.mtime.toISOString(),
    pool: 'bot',
    ...shards,
  };
}

export function resolveBotSkillsDir(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'bot-skills');
}

export function resolveEnabledPartnerSkillIds(manifest: {
  skills?: readonly string[];
  skillGrants?: Readonly<Record<string, { enabled: boolean }>>;
}): string[] {
  const enabled = new Set<string>();
  for (const entry of manifest.skills ?? []) if (!entry.startsWith('shared:')) enabled.add(entry);
  if (manifest.skillGrants) {
    for (const [entry, policy] of Object.entries(manifest.skillGrants)) {
      if (entry.startsWith('shared:')) continue;
      if (policy.enabled) enabled.add(entry);
      else enabled.delete(entry);
    }
  }
  return [...enabled].sort();
}

export function listBotPoolSkills(stateDir: string): BotPoolSkillSummary[] {
  const botSkillsDir = resolveBotSkillsDir(stateDir);
  if (!fs.existsSync(botSkillsDir)) return [];
  const summaries: BotPoolSkillSummary[] = [];
  for (const entry of fs.readdirSync(botSkillsDir, { withFileTypes: true })) {
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !SAFE_SKILL_ID_RE.test(entry.name)) continue;
    const skillMdPath = path.join(botSkillsDir, entry.name, 'SKILL.md');
    if (fs.existsSync(skillMdPath)) summaries.push(buildBotSkillSummary(entry.name, skillMdPath, fs.readFileSync(skillMdPath)));
  }
  return summaries.sort((a, b) => a.id.localeCompare(b.id));
}

export function getBotPoolSkill(stateDir: string, skillId: string): BotPoolSkillDetail | undefined {
  const safeId = assertSafeBotSkillId(skillId);
  const skillMdPath = path.join(resolveBotSkillsDir(stateDir), safeId, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) return undefined;
  const raw = fs.readFileSync(skillMdPath);
  return { ...buildBotSkillSummary(safeId, skillMdPath, raw), content: raw.toString('utf8') };
}

export function upsertBotPoolSkill(stateDir: string, skillId: string, content: string): BotPoolSkillSummary {
  const safeId = assertSafeBotSkillId(skillId);
  const skillMdPath = path.join(resolveBotSkillsDir(stateDir), safeId, 'SKILL.md');
  writeFileAtomic(skillMdPath, content);
  return buildBotSkillSummary(safeId, skillMdPath, Buffer.from(content, 'utf8'));
}

export function importDirToBotPool(
  stateDir: string, skillId: string, sourceDir: string, options?: { source?: string; importedAt?: string },
): BotPoolSkillSummary {
  const safeId = assertSafeBotSkillId(skillId);
  if (!fs.existsSync(path.join(sourceDir, 'SKILL.md'))) throw new Error(`Source skill directory "${sourceDir}" is missing SKILL.md.`);
  const dstDir = path.join(resolveBotSkillsDir(stateDir), safeId);
  if (path.resolve(sourceDir) !== path.resolve(dstDir) && fs.existsSync(dstDir)) fs.rmSync(dstDir, { recursive: true, force: true });
  copyDirPreservingMode(sourceDir, dstDir);
  writeSkillOriginMetadata(dstDir, { sourceDir, source: options?.source ?? 'local', importedAt: options?.importedAt });
  const dstSkillMd = path.join(dstDir, 'SKILL.md');
  return buildBotSkillSummary(safeId, dstSkillMd, fs.readFileSync(dstSkillMd));
}

export function exportBotPoolSkillArchive(
  stateDir: string,
  skillId: string,
  options?: { wrapInRootDir?: boolean },
): Buffer {
  const safeId = assertSafeBotSkillId(skillId);
  const skillDir = path.join(resolveBotSkillsDir(stateDir), safeId);
  return exportSkillDirectoryToArchive(skillDir, {
    rootDirName: options?.wrapInRootDir === false ? undefined : safeId,
    wrapInRootDir: options?.wrapInRootDir,
  });
}

function pointsIntoBotPool(linkPath: string, partnerSkillsDir: string, botSkillsDir: string): boolean {
  let rawTarget: string;
  try { rawTarget = fs.readlinkSync(linkPath); } catch { return false; }
  const resolvedTarget = path.resolve(partnerSkillsDir, rawTarget);
  const realBotDir = safeRealpathSync(botSkillsDir) ?? botSkillsDir;
  const realTarget = safeRealpathSync(resolvedTarget) ?? resolvedTarget;
  return isWithinDir(botSkillsDir, resolvedTarget) || isWithinDir(realBotDir, realTarget);
}

export function deleteBotPoolSkill(stateDir: string, skillId: string): boolean {
  const safeId = assertSafeBotSkillId(skillId);
  const botSkillsDir = resolveBotSkillsDir(stateDir);
  const targetDir = path.join(botSkillsDir, safeId);
  if (!fs.existsSync(targetDir)) return false;
  fs.rmSync(targetDir, { recursive: true, force: true });
  const partnersDir = path.join(path.resolve(stateDir), 'partners');
  if (fs.existsSync(partnersDir)) {
    for (const p of fs.readdirSync(partnersDir, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const partnerSkillsDir = path.join(partnersDir, p.name, 'skills');
      const linkPath = path.join(partnerSkillsDir, safeId);
      try {
        if (fs.lstatSync(linkPath).isSymbolicLink() && pointsIntoBotPool(linkPath, partnerSkillsDir, botSkillsDir)) fs.unlinkSync(linkPath);
      } catch { /* ignore */ }
    }
  }
  return true;
}

function linkSkillIntoPartnerDir(targetDir: string, destPath: string): void {
  const realTarget = safeRealpathSync(targetDir) ?? path.resolve(targetDir);
  try {
    const stat = fs.lstatSync(destPath);
    if (stat.isSymbolicLink() && safeRealpathSync(destPath) === realTarget) return;
    fs.rmSync(destPath, { recursive: true, force: true });
  } catch { /* missing */ }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try { fs.symlinkSync(targetDir, destPath, 'dir'); } catch { copyDirPreservingMode(targetDir, destPath); }
}

export function syncPartnerBotSkillSymlinks(
  stateDir: string, partnerDir: string, enabledSkillIds: readonly string[],
): { linked: string[]; unlinked: string[] } {
  const botSkillsDir = resolveBotSkillsDir(stateDir);
  const partnerSkillsDir = path.join(path.resolve(partnerDir), 'skills');
  const enabledSet = new Set(enabledSkillIds.filter((id) => !id.startsWith('shared:')).map(assertSafeBotSkillId));
  const linked: string[] = [];
  const unlinked: string[] = [];
  if (fs.existsSync(partnerSkillsDir)) {
    for (const entry of fs.readdirSync(partnerSkillsDir, { withFileTypes: true })) {
      const entryPath = path.join(partnerSkillsDir, entry.name);
      if (entry.isSymbolicLink() && !enabledSet.has(entry.name) && pointsIntoBotPool(entryPath, partnerSkillsDir, botSkillsDir)) {
        fs.unlinkSync(entryPath);
        unlinked.push(entry.name);
      }
    }
  }
  for (const skillId of enabledSet) {
    const botSkillDir = path.join(botSkillsDir, skillId);
    if (!fs.existsSync(path.join(botSkillDir, 'SKILL.md'))) continue;
    linkSkillIntoPartnerDir(botSkillDir, path.join(partnerSkillsDir, skillId));
    linked.push(skillId);
  }
  return { linked: linked.sort(), unlinked: unlinked.sort() };
}

export function migrateLegacyPartnerPrivateSkillsToBotPool(
  stateDir: string,
): { migrated: Array<{ partnerId: string; skillId: string }> } {
  const partnersDir = path.join(path.resolve(stateDir), 'partners');
  if (!fs.existsSync(partnersDir)) return { migrated: [] };
  const botSkillsDir = resolveBotSkillsDir(stateDir);
  const migrated: Array<{ partnerId: string; skillId: string }> = [];
  for (const pEntry of fs.readdirSync(partnersDir, { withFileTypes: true })) {
    if (!pEntry.isDirectory()) continue;
    const partnerSkillsDir = path.join(partnersDir, pEntry.name, 'skills');
    if (!fs.existsSync(partnerSkillsDir)) continue;
    for (const sEntry of fs.readdirSync(partnerSkillsDir, { withFileTypes: true })) {
      if (!SAFE_SKILL_ID_RE.test(sEntry.name)) continue;
      const skillPath = path.join(partnerSkillsDir, sEntry.name);
      if (fs.lstatSync(skillPath).isSymbolicLink() || !sEntry.isDirectory() || !fs.existsSync(path.join(skillPath, 'SKILL.md'))) continue;
      const botTarget = path.join(botSkillsDir, sEntry.name);
      if (!fs.existsSync(path.join(botTarget, 'SKILL.md'))) {
        fs.mkdirSync(botSkillsDir, { recursive: true });
        try { fs.renameSync(skillPath, botTarget); } catch {
          copyDirPreservingMode(skillPath, botTarget);
          fs.rmSync(skillPath, { recursive: true, force: true });
        }
      } else fs.rmSync(skillPath, { recursive: true, force: true });
      linkSkillIntoPartnerDir(botTarget, skillPath);
      migrated.push({ partnerId: pEntry.name, skillId: sEntry.name });
    }
  }
  return { migrated };
}

export function seedBundledBotSkills(
  stateDir: string, bundledBotSkillsDir = DEFAULT_BUNDLED_BOT_SKILLS_DIR, requiredSkillIds?: readonly string[],
): string[] {
  const resolvedBundled = path.resolve(bundledBotSkillsDir);
  if (!fs.existsSync(resolvedBundled)) return [];
  const botSkillsDir = resolveBotSkillsDir(stateDir);
  const filterSet = requiredSkillIds ? new Set(requiredSkillIds.map((id) => id.trim()).filter(Boolean)) : undefined;
  const seeded: string[] = [];
  for (const entry of fs.readdirSync(resolvedBundled, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SAFE_SKILL_ID_RE.test(entry.name) || (filterSet && !filterSet.has(entry.name))) continue;
    const srcDir = path.join(resolvedBundled, entry.name);
    const dstDir = path.join(botSkillsDir, entry.name);
    if (!fs.existsSync(path.join(srcDir, 'SKILL.md')) || fs.existsSync(path.join(dstDir, 'SKILL.md'))) continue;
    copyDirPreservingMode(srcDir, dstDir);
    seeded.push(entry.name);
  }
  return seeded.sort();
}
