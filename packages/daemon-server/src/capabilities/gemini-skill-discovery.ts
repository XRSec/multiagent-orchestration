/**
 * Purpose: Read-only multi-source skill discovery across partner, workspace, mbot, and Gemini native directories.
 * Context: Resolves precedence, symlink cycles, SKILL.md YAML frontmatter, and .mbot/skills import status without host mutations.
 * Exports/Usage: Export discoverMergedSkills, resolveRequestedSkillEntries, and discovery types from './gemini-skill-discovery.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { SkillPoolKind } from './types.ts';

export type DiscoveredSkillSource = 'partner' | 'workspace' | 'mbot' | 'bot-pool' | 'gemini-native';

export interface DiscoveredSkillSummary {
  id: string;
  name: string;
  description: string;
  source: DiscoveredSkillSource;
  sourceDir: string;
  skillMdPath: string;
  disableModelInvocation: boolean;
  imported: boolean;
  pool?: SkillPoolKind;
}

export interface DiscoverMergedSkillsOptions {
  cwd?: string;
  stateDir: string;
  partnerDir?: string;
  hostHomeDir?: string;
}

interface ParsedDiscoveryFrontmatter {
  name: string;
  description: string;
  disableModelInvocation: boolean;
}

const SAFE_SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function isSafeSkillId(candidate: string): boolean {
  return SAFE_SKILL_ID_RE.test(candidate) && !candidate.includes('..');
}

export function safeRealpath(targetPath: string): string | undefined {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function isDirectorySafe(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isReadableFileSafe(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function stripWrappingQuotes(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '');
}

function parseDiscoveryFrontmatter(markdown: string): ParsedDiscoveryFrontmatter {
  const normalized = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { name: '', description: '', disableModelInvocation: false };
  }
  let name = '';
  let description = '';
  let disableModelInvocation = false;
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = stripWrappingQuotes(kv[2]);
    if (key === 'name' && val) name = val;
    else if (key === 'description' && val) description = val;
    else if (key === 'disable-model-invocation') disableModelInvocation = val.toLowerCase() === 'true';
  }
  return { name, description, disableModelInvocation };
}

function readSkillEntry(
  realEntryDir: string,
  entryName: string,
  source: DiscoveredSkillSource,
): Omit<DiscoveredSkillSummary, 'imported'> | undefined {
  const realSkillMd = safeRealpath(path.join(realEntryDir, 'SKILL.md'));
  if (!realSkillMd || !isReadableFileSafe(realSkillMd)) return undefined;
  let markdown: string;
  try {
    markdown = fs.readFileSync(realSkillMd, 'utf8');
  } catch {
    return undefined;
  }
  const fm = parseDiscoveryFrontmatter(markdown);
  const id = fm.name && isSafeSkillId(fm.name)
    ? fm.name
    : isSafeSkillId(entryName)
      ? entryName
      : '';
  if (!id) return undefined;
  return {
    id,
    name: fm.name || id,
    description: fm.description,
    source,
    sourceDir: realEntryDir,
    skillMdPath: realSkillMd,
    disableModelInvocation: fm.disableModelInvocation,
  };
}

function scanSkillRoot(
  rootDir: string,
  source: DiscoveredSkillSource,
  visitedDirs: Set<string>,
): Array<Omit<DiscoveredSkillSummary, 'imported'>> {
  const realRoot = safeRealpath(rootDir);
  if (!realRoot || visitedDirs.has(realRoot) || !isDirectorySafe(realRoot)) return [];
  visitedDirs.add(realRoot);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const results: Array<Omit<DiscoveredSkillSummary, 'imported'>> = [];
  for (const entry of entries) {
    if (entry.name.endsWith('.lock') || entry.name === '.git') continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const realChild = safeRealpath(path.join(realRoot, entry.name));
    if (!realChild || visitedDirs.has(realChild) || !isDirectorySafe(realChild)) continue;
    visitedDirs.add(realChild);
    const parsed = readSkillEntry(realChild, entry.name, source);
    if (parsed) results.push(parsed);
  }
  return results;
}

function buildSourceRoots(
  opts: DiscoverMergedSkillsOptions,
): ReadonlyArray<{ source: DiscoveredSkillSource; dir: string }> {
  const roots: Array<{ source: DiscoveredSkillSource; dir: string }> = [];
  if (opts.partnerDir?.trim()) {
    roots.push({ source: 'partner', dir: path.join(opts.partnerDir.trim(), 'skills') });
  }
  if (opts.cwd?.trim()) {
    const cwd = opts.cwd.trim();
    roots.push({ source: 'workspace', dir: path.join(cwd, '.gemini', 'skills') });
    roots.push({ source: 'workspace', dir: path.join(cwd, '.agents', 'skills') });
  }
  roots.push({ source: 'mbot', dir: path.join(opts.stateDir, 'skills') });
  roots.push({ source: 'bot-pool', dir: path.join(opts.stateDir, 'bot-skills') });
  const home = opts.hostHomeDir === undefined ? os.homedir() : opts.hostHomeDir.trim();
  if (home) {
    roots.push({ source: 'gemini-native', dir: path.join(home, '.gemini', 'config', 'skills') });
    roots.push({ source: 'gemini-native', dir: path.join(home, '.gemini', 'antigravity-cli', 'skills') });
    roots.push({ source: 'gemini-native', dir: path.join(home, '.agents', 'skills') });
  }
  return roots;
}

function collectPoolSkillIds(dirPath: string, source: DiscoveredSkillSource): Set<string> {
  const entries = scanSkillRoot(dirPath, source, new Set<string>());
  return new Set(entries.map((entry) => entry.id));
}

export function discoverMergedSkills(opts: DiscoverMergedSkillsOptions): DiscoveredSkillSummary[] {
  const mbotIds = collectPoolSkillIds(path.join(opts.stateDir, 'skills'), 'mbot');
  const botPoolIds = collectPoolSkillIds(path.join(opts.stateDir, 'bot-skills'), 'bot-pool');
  const visitedDirs = new Set<string>();
  const merged = new Map<string, DiscoveredSkillSummary>();
  for (const { source, dir } of buildSourceRoots(opts)) {
    for (const entry of scanSkillRoot(dir, source, visitedDirs)) {
      if (merged.has(entry.id)) continue;
      const pool: SkillPoolKind | undefined =
        source === 'bot-pool' ? 'bot' : source === 'mbot' ? 'global' : undefined;
      merged.set(entry.id, {
        ...entry,
        imported: source === 'mbot' || source === 'bot-pool' || mbotIds.has(entry.id) || botPoolIds.has(entry.id),
        ...(pool ? { pool } : {}),
      });
    }
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveRequestedSkillEntries(
  skillIds: readonly string[],
  opts: DiscoverMergedSkillsOptions,
): DiscoveredSkillSummary[] {
  if (skillIds.length === 0) return [];
  const byId = new Map(discoverMergedSkills(opts).map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const resolved: DiscoveredSkillSummary[] = [];
  for (const rawId of skillIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    if (match) resolved.push(match);
  }
  return resolved;
}
