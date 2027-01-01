/**
 * Purpose: Zero-pollution runtime skill projection for AGY (.agents/skills) and Claude Code plugins.
 * Context: Materializes allowlisted and per-turn skills via symlink (with copy fallback) without mutating sources.
 * Exports/Usage: Export materializeSkillsToDir, collectResolvedSkillEntries, syncClaudePluginSkillsDir, and skill source types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly compatible) and ../contracts.ts.
 */
import fsSync from 'node:fs';
import path from 'node:path';
import type { PartnerManifest, PartnerRuntimeSnapshot, ResolvedSkillGrant } from '../contracts.ts';

export type ExternalSkillOrigin = 'partner' | 'workspace' | 'mbot' | 'bot-pool' | 'gemini-native';

export interface ExternalSkillSource {
  id: string;
  name?: string;
  description?: string;
  source: ExternalSkillOrigin;
  sourceDir: string;
  skillMdPath: string;
  disableModelInvocation?: boolean;
}

export interface MaterializeSkillEntry {
  id: string;
  sourceDir: string;
}

function validateSkillId(id: string): string {
  const trimmed = id.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    throw new Error(`Invalid skill identifier "${id}".`);
  }
  return trimmed;
}

function hasSkillMd(dirPath: string): boolean {
  try {
    const skillMd = path.join(dirPath, 'SKILL.md');
    return fsSync.statSync(skillMd).isFile();
  } catch {
    return false;
  }
}

function projectSingleSkillDir(realTargetDir: string, entry: MaterializeSkillEntry): string {
  const id = validateSkillId(entry.id);
  const realSource = fsSync.realpathSync(entry.sourceDir);
  if (!hasSkillMd(realSource)) {
    throw new Error(`Skill "${id}" is missing SKILL.md in ${realSource}.`);
  }
  const dest = path.join(realTargetDir, id);
  if (path.resolve(dest) === realSource) {
    return id;
  }
  fsSync.rmSync(dest, { recursive: true, force: true });
  try {
    fsSync.symlinkSync(realSource, dest, 'dir');
  } catch {
    fsSync.cpSync(realSource, dest, { recursive: true, dereference: true });
  }
  return id;
}

export async function materializeSkillsToDir(
  targetSkillsDir: string,
  entries: readonly MaterializeSkillEntry[],
): Promise<string[]> {
  const resolvedTarget = path.resolve(targetSkillsDir);
  fsSync.mkdirSync(resolvedTarget, { recursive: true });
  const realTargetDir = fsSync.realpathSync(resolvedTarget);

  const uniqueEntries = new Map<string, MaterializeSkillEntry>();
  for (const entry of entries) {
    const id = validateSkillId(entry.id);
    if (!uniqueEntries.has(id)) {
      uniqueEntries.set(id, { id, sourceDir: entry.sourceDir });
    }
  }

  const materialized: string[] = [];
  for (const entry of uniqueEntries.values()) {
    materialized.push(projectSingleSkillDir(realTargetDir, entry));
  }
  return materialized.sort();
}

function resolveGrantSourceDir(
  grant: ResolvedSkillGrant,
  bundlePrivateSkillDirs: ReadonlyMap<string, string>,
  sharedSkillsRootDir: string | undefined,
  externalMap: ReadonlyMap<string, ExternalSkillSource>,
): string | undefined {
  if (grant.sourceDir?.trim() && hasSkillMd(grant.sourceDir)) {
    return grant.sourceDir;
  }
  if (grant.source === 'private') {
    const priv = bundlePrivateSkillDirs.get(grant.name);
    if (priv && hasSkillMd(priv)) return priv;
  }
  if (sharedSkillsRootDir) {
    const sharedCandidate = path.join(path.resolve(sharedSkillsRootDir), grant.name);
    if (hasSkillMd(sharedCandidate)) return sharedCandidate;
  }
  return externalMap.get(grant.name)?.sourceDir;
}

export function collectResolvedSkillEntries(
  snapshot: PartnerRuntimeSnapshot,
  bundlePrivateSkillDirs: ReadonlyMap<string, string>,
  sharedSkillsRootDir?: string,
  externalSkills?: readonly ExternalSkillSource[],
): MaterializeSkillEntry[] {
  const externalMap = new Map<string, ExternalSkillSource>();
  for (const ext of externalSkills ?? []) {
    if (!externalMap.has(ext.id)) {
      externalMap.set(ext.id, ext);
    }
  }

  const entries = new Map<string, MaterializeSkillEntry>();
  for (const grant of snapshot.resolvedSkills) {
    const id = validateSkillId(grant.name);
    if (entries.has(id)) continue;
    const sourceDir = resolveGrantSourceDir(
      grant,
      bundlePrivateSkillDirs,
      sharedSkillsRootDir,
      externalMap,
    );
    if (sourceDir) {
      entries.set(id, { id, sourceDir });
    }
  }

  return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function syncClaudePluginSkillsDir(
  partnerPluginDir: string,
  manifest: PartnerManifest,
  entries: readonly MaterializeSkillEntry[],
): Promise<string | undefined> {
  const resolvedPluginDir = path.resolve(partnerPluginDir);
  if (entries.length === 0) {
    fsSync.rmSync(resolvedPluginDir, { recursive: true, force: true });
    return undefined;
  }

  const pluginMetaDir = path.join(resolvedPluginDir, '.claude-plugin');
  fsSync.mkdirSync(pluginMetaDir, { recursive: true });
  const pluginJson = {
    name: manifest.id,
    description: manifest.description || manifest.name,
    version: '1.0.0',
  };
  fsSync.writeFileSync(
    path.join(pluginMetaDir, 'plugin.json'),
    `${JSON.stringify(pluginJson, null, 2)}\n`,
    'utf8',
  );

  const pluginSkillsDir = path.join(resolvedPluginDir, 'skills');
  fsSync.rmSync(pluginSkillsDir, { recursive: true, force: true });
  await materializeSkillsToDir(pluginSkillsDir, entries);
  return resolvedPluginDir;
}

export interface CompactSkillIndexEntry {
  readonly name: string;
  readonly trigger: string;
  readonly path: string;
}

export function partitionSkillsByPinning(
  resolvedSkills: readonly ResolvedSkillGrant[],
): { readonly pinned: ResolvedSkillGrant[]; readonly unpinned: ResolvedSkillGrant[] } {
  const sorted = [...resolvedSkills].sort((a, b) => a.name.localeCompare(b.name));
  const pinned: ResolvedSkillGrant[] = [];
  const unpinned: ResolvedSkillGrant[] = [];
  for (const skill of sorted) {
    if (skill.pinned === true) {
      pinned.push(skill);
    } else {
      unpinned.push(skill);
    }
  }
  return { pinned, unpinned };
}

export function formatAvailableSkillsIndex(unpinnedSkills: readonly ResolvedSkillGrant[]): string {
  if (unpinnedSkills.length === 0) {
    return '';
  }
  const sorted = [...unpinnedSkills].sort((a, b) => a.name.localeCompare(b.name));
  const indexLines = ['## Available Skills (load via mbot_codemode `tools.load_skill({ id })`)'];
  for (const skill of sorted) {
    const desc = (skill.description ?? 'No description').replace(/\s+/g, ' ').trim();
    indexLines.push(`${skill.name}: ${desc} [sha256:${skill.contentSha256}]`);
  }
  return indexLines.join('\n');
}

export function formatCompactAvailableSkillsXml(
  entries: readonly CompactSkillIndexEntry[],
): string {
  if (entries.length === 0) {
    return '';
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const lines = ['<available_skills>'];
  for (const entry of sorted) {
    const trigger = entry.trigger.replace(/\s+/g, ' ').trim() || 'No description';
    lines.push(`- name: ${entry.name} | trigger: ${trigger} | path: ${entry.path}`);
  }
  lines.push('</available_skills>');
  return lines.join('\n');
}
