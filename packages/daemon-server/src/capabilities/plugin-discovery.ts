/**
 * Purpose: Read-only discovery of local AGY, Claude Code, and Agent-Plugins packages with component inspection.
 * Context: Scans ~/.gemini/config/plugins, ~/.agents/plugins, and ~/.claude/plugins without mutating host configs.
 * Exports/Usage: Export frozen plugin discovery types, PluginDiscoveryRoots, listDiscoveredPlugins, and discoverPluginsWithSpecs.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./plugin-discovery-parsers.ts, and ./registry-service.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServerSpec } from '@multiagent/agent-bridge/contracts';
import { safeRealpath } from './gemini-skill-discovery.ts';
import {
  extractClaudeEntries,
  extractMcpServerMap,
  isDir,
  isFile,
  isPlainObject,
  isSafeId,
  normalizePluginMcpSpec,
  readClaudeEnabledMap,
  readJsonObject,
  readJsonUnknown,
  readPluginManifest,
  readTrimmedString,
  sanitizeId,
  sanitizeStdioForDisplay,
  sanitizeUrlForDisplay,
  type RawClaudeEntry,
} from './plugin-discovery-parsers.ts';
import { parseSkillFrontmatter, type CapabilityRegistryService } from './registry-service.ts';
import type {
  DiscoveredPluginMcpServer,
  DiscoveredPluginSkill,
  DiscoveredPluginSource,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  PluginDiscoveryRoots,
  PluginImportStatus,
} from './types.ts';

export type {
  DiscoveredPluginMcpServer,
  DiscoveredPluginSkill,
  DiscoveredPluginSource,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  ImportPluginInput,
  ImportPluginResult,
  PluginDiscoveryRoots,
  PluginImportStatus,
} from './types.ts';

export interface DiscoveredPluginMcpWithSpec {
  readonly summary: DiscoveredPluginMcpServer;
  readonly spec: McpServerSpec;
}

export interface DiscoveredPluginDetailed {
  readonly summary: DiscoveredPluginSummary;
  readonly mcpSpecs: readonly DiscoveredPluginMcpWithSpec[];
}

const MCP_CONFIG_FILENAMES = ['mcp_config.json', 'mcp.json', '.mcp.json'] as const;

function resolveRoots(roots: PluginDiscoveryRoots = {}): Required<PluginDiscoveryRoots> {
  const home = os.homedir();
  return {
    agyPluginsDir: roots.agyPluginsDir ?? path.join(home, '.gemini', 'config', 'plugins'),
    agentsPluginsDir: roots.agentsPluginsDir ?? path.join(home, '.agents', 'plugins'),
    claudeInstalledPluginsPath: roots.claudeInstalledPluginsPath ?? path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    claudeSettingsPath: roots.claudeSettingsPath ?? path.join(home, '.claude', 'settings.json'),
    enableCliFallback: roots.enableCliFallback ?? false,
  };
}

function collectMcpFromMap(
  map: Record<string, unknown>,
  seen: Set<string>,
  ownedMcpNames: ReadonlySet<string>,
  out: DiscoveredPluginMcpWithSpec[],
): void {
  for (const [serverName, rawSpec] of Object.entries(map)) {
    if (!isSafeId(serverName) || seen.has(serverName)) continue;
    const norm = normalizePluginMcpSpec(rawSpec);
    if (!norm) continue;
    seen.add(serverName);
    const urlOrCommand =
      norm.spec.type === 'http'
        ? sanitizeUrlForDisplay(norm.spec.url)
        : sanitizeStdioForDisplay(norm.spec.command, norm.spec.args);
    out.push({
      spec: norm.spec,
      summary: {
        name: serverName,
        type: norm.displayType,
        urlOrCommand,
        alreadyImported: ownedMcpNames.has(serverName),
      },
    });
  }
}

function inspectPluginMcpServers(
  installPath: string,
  manifest: Record<string, unknown>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginMcpWithSpec[] {
  const sources: Array<Record<string, unknown> | undefined> = MCP_CONFIG_FILENAMES.map((name) => {
    const obj = readJsonObject(path.join(installPath, name));
    return obj ? (extractMcpServerMap(obj) ?? obj) : undefined;
  });
  sources.push(extractMcpServerMap(manifest));

  const seen = new Set<string>();
  const out: DiscoveredPluginMcpWithSpec[] = [];
  for (const map of sources) {
    if (map) collectMcpFromMap(map, seen, ownedMcpNames, out);
  }
  return out.sort((a, b) => a.summary.name.localeCompare(b.summary.name));
}

function readPluginSkillEntry(
  skillsRoot: string,
  entry: fs.Dirent,
  ownedSkillIds: ReadonlySet<string>,
): DiscoveredPluginSkill | undefined {
  if (entry.name.startsWith('.') || entry.name.endsWith('.lock') || !isSafeId(entry.name)) return undefined;
  const rawDir = path.join(skillsRoot, entry.name);
  const realDir = entry.isSymbolicLink() ? safeRealpath(rawDir) : rawDir;
  if (!realDir || !isDir(realDir)) return undefined;
  const skillMdPath = path.join(realDir, 'SKILL.md');
  if (!isFile(skillMdPath)) return undefined;
  const { name, description } = parseSkillFrontmatter(fs.readFileSync(skillMdPath, 'utf8'), entry.name);
  return { id: entry.name, name, description, sourceDir: realDir, alreadyImported: ownedSkillIds.has(entry.name) };
}

function inspectPluginSkills(installPath: string, ownedSkillIds: ReadonlySet<string>): DiscoveredPluginSkill[] {
  const skillsRoot = path.join(installPath, 'skills');
  if (!isDir(skillsRoot)) return [];
  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: DiscoveredPluginSkill[] = [];
  for (const entry of entries) {
    const skill = readPluginSkillEntry(skillsRoot, entry, ownedSkillIds);
    if (skill) out.push(skill);
  }
  return out;
}

function inspectPluginRules(installPath: string): string[] {
  const rulesDir = path.join(installPath, 'rules');
  if (!isDir(rulesDir)) return [];
  return fs
    .readdirSync(rulesDir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.name.endsWith('.md') && (e.isFile() || e.isSymbolicLink()))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

function collectHookKeysFromJson(obj: Record<string, unknown>, out: Set<string>): void {
  if (isPlainObject(obj.hooks)) {
    for (const key of Object.keys(obj.hooks)) out.add(key);
    return;
  }
  for (const [key, val] of Object.entries(obj)) {
    if (Array.isArray(val)) out.add(key);
    else if (isPlainObject(val)) {
      for (const sub of Object.keys(val)) out.add(sub);
    }
  }
}

function inspectPluginHooks(installPath: string): string[] {
  const collected = new Set<string>();
  const hooksJson = readJsonObject(path.join(installPath, 'hooks.json'));
  if (hooksJson) collectHookKeysFromJson(hooksJson, collected);
  const hooksDir = path.join(installPath, 'hooks');
  if (isDir(hooksDir)) {
    for (const entry of fs.readdirSync(hooksDir, { withFileTypes: true })) {
      if (!entry.name.startsWith('.')) collected.add(entry.name);
    }
  }
  return [...collected].sort((a, b) => a.localeCompare(b));
}

function computeImportStatus(
  skills: readonly DiscoveredPluginSkill[],
  mcpServers: readonly DiscoveredPluginMcpServer[],
): PluginImportStatus {
  const total = skills.length + mcpServers.length;
  if (total === 0) return 'not_imported';
  const importedCount =
    skills.filter((s) => s.alreadyImported).length +
    mcpServers.filter((m) => m.alreadyImported).length;
  if (importedCount === total) return 'imported';
  return importedCount > 0 ? 'partial' : 'not_imported';
}

function extractManifestMeta(
  manifest: Record<string, unknown>,
  fallbackId: string,
  versionOverride?: string,
): { name: string; displayName?: string; version?: string; description: string; manifestEnabled: boolean } {
  const name = readTrimmedString(manifest, 'name') ?? fallbackId;
  const displayName = readTrimmedString(manifest, 'displayName');
  const version = versionOverride ?? readTrimmedString(manifest, 'version');
  const description = typeof manifest.description === 'string' ? manifest.description.trim() : '';
  const manifestEnabled = typeof manifest.enabled === 'boolean' ? manifest.enabled : true;
  return { name, displayName, version, description, manifestEnabled };
}

function buildPluginRecord(input: {
  id: string;
  source: DiscoveredPluginSource;
  installPath: string;
  enabledInHost: boolean;
  versionOverride?: string;
  ownedSkillIds: ReadonlySet<string>;
  ownedMcpNames: ReadonlySet<string>;
}): DiscoveredPluginDetailed {
  const manifest = readPluginManifest(input.installPath);
  const meta = extractManifestMeta(manifest, input.id, input.versionOverride);
  const skills = inspectPluginSkills(input.installPath, input.ownedSkillIds);
  const mcpSpecs = inspectPluginMcpServers(input.installPath, manifest, input.ownedMcpNames);
  const mcpServers = mcpSpecs.map((item) => item.summary);

  return {
    summary: {
      id: input.id,
      name: meta.name,
      ...(meta.displayName ? { displayName: meta.displayName } : {}),
      source: input.source,
      ...(meta.version ? { version: meta.version } : {}),
      description: meta.description,
      enabledInHost: input.enabledInHost && meta.manifestEnabled,
      installPath: input.installPath,
      skills,
      mcpServers,
      rules: inspectPluginRules(input.installPath),
      hooks: inspectPluginHooks(input.installPath),
      importStatus: computeImportStatus(skills, mcpServers),
    },
    mcpSpecs,
  };
}

function resolvePluginId(dirName: string, installPath: string): string | undefined {
  if (isSafeId(dirName)) return dirName;
  const manifestName = readTrimmedString(readPluginManifest(installPath), 'name');
  return (manifestName ? sanitizeId(manifestName) : undefined) ?? sanitizeId(dirName);
}

function scanDirectoryPlugins(
  rootDir: string,
  source: Exclude<DiscoveredPluginSource, 'claude-code'>,
  ownedSkillIds: ReadonlySet<string>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginDetailed[] {
  if (!isDir(rootDir)) return [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: DiscoveredPluginDetailed[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.lock')) continue;
    const rawPath = path.join(rootDir, entry.name);
    const installPath = entry.isSymbolicLink() ? safeRealpath(rawPath) : rawPath;
    if (!installPath || !isDir(installPath)) continue;
    const id = resolvePluginId(entry.name, installPath);
    if (id) out.push(buildPluginRecord({ id, source, installPath, enabledInHost: true, ownedSkillIds, ownedMcpNames }));
  }
  return out;
}

function buildClaudePluginItem(
  entry: RawClaudeEntry,
  enabledMap: Record<string, unknown>,
  ownedSkillIds: ReadonlySet<string>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginDetailed | undefined {
  const realInstallPath = safeRealpath(entry.installPath);
  if (!realInstallPath || !isDir(realInstallPath)) return undefined;
  const baseKey = entry.rawKey.includes('@') ? entry.rawKey.split('@')[0] : entry.rawKey;
  const id = sanitizeId(baseKey) ?? resolvePluginId(path.basename(realInstallPath), realInstallPath);
  if (!id) return undefined;
  const enabledVal = enabledMap[entry.rawKey] ?? enabledMap[id];
  return buildPluginRecord({
    id,
    source: 'claude-code',
    installPath: realInstallPath,
    enabledInHost: enabledVal !== false,
    versionOverride: entry.version,
    ownedSkillIds,
    ownedMcpNames,
  });
}

function scanClaudePlugins(
  installedPluginsPath: string,
  settingsPath: string,
  ownedSkillIds: ReadonlySet<string>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginDetailed[] {
  const rawInstalled = readJsonUnknown(installedPluginsPath);
  if (!rawInstalled) return [];
  const enabledMap = readClaudeEnabledMap(settingsPath);
  const out: DiscoveredPluginDetailed[] = [];
  for (const entry of extractClaudeEntries(rawInstalled)) {
    const built = buildClaudePluginItem(entry, enabledMap, ownedSkillIds, ownedMcpNames);
    if (built) out.push(built);
  }
  return out;
}

function parseAgyCliPluginItem(
  item: unknown,
  ownedSkillIds: ReadonlySet<string>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginDetailed | undefined {
  if (!isPlainObject(item)) return undefined;
  const rawPath = readTrimmedString(item, 'installPath') ?? readTrimmedString(item, 'path');
  if (!rawPath) return undefined;
  const realPath = safeRealpath(rawPath);
  if (!realPath || !isDir(realPath)) return undefined;
  const id = sanitizeId(String(item.id ?? item.name ?? path.basename(realPath)));
  if (!id) return undefined;
  return buildPluginRecord({
    id,
    source: 'antigravity',
    installPath: realPath,
    enabledInHost: item.enabled !== false,
    ownedSkillIds,
    ownedMcpNames,
  });
}

function scanAgyCliFallback(
  ownedSkillIds: ReadonlySet<string>,
  ownedMcpNames: ReadonlySet<string>,
): DiscoveredPluginDetailed[] {
  try {
    const stdout = execFileSync('agy', ['plugin', 'list', '--json'], { timeout: 1500, encoding: 'utf8' });
    const parsed = JSON.parse(stdout) as unknown;
    const items = Array.isArray(parsed) ? parsed : isPlainObject(parsed) && Array.isArray(parsed.plugins) ? parsed.plugins : [];
    return items
      .map((item) => parseAgyCliPluginItem(item, ownedSkillIds, ownedMcpNames))
      .filter((entry): entry is DiscoveredPluginDetailed => Boolean(entry));
  } catch {
    return [];
  }
}

function comparePlugins(a: DiscoveredPluginDetailed, b: DiscoveredPluginDetailed): number {
  const byName = a.summary.name.localeCompare(b.summary.name);
  if (byName !== 0) return byName;
  const bySource = a.summary.source.localeCompare(b.summary.source);
  return bySource !== 0 ? bySource : a.summary.id.localeCompare(b.summary.id);
}

export function discoverPluginsWithSpecs(
  registry: CapabilityRegistryService,
  roots?: PluginDiscoveryRoots,
): DiscoveredPluginDetailed[] {
  const resolved = resolveRoots(roots);
  const ownedSkillIds = new Set(registry.listSkills().map((s) => s.id));
  const ownedMcpNames = new Set(Object.keys(registry.getMcpConfig().servers));
  const combined = [
    ...scanDirectoryPlugins(resolved.agyPluginsDir, 'antigravity', ownedSkillIds, ownedMcpNames),
    ...scanDirectoryPlugins(resolved.agentsPluginsDir, 'agents', ownedSkillIds, ownedMcpNames),
    ...scanClaudePlugins(resolved.claudeInstalledPluginsPath, resolved.claudeSettingsPath, ownedSkillIds, ownedMcpNames),
    ...(resolved.enableCliFallback ? scanAgyCliFallback(ownedSkillIds, ownedMcpNames) : []),
  ];
  const deduped = new Map<string, DiscoveredPluginDetailed>();
  for (const item of combined) {
    const key = `${item.summary.source}:${item.summary.id}`;
    if (!deduped.has(key)) deduped.set(key, item);
  }
  return [...deduped.values()].sort(comparePlugins);
}

export function listDiscoveredPlugins(
  registry: CapabilityRegistryService,
  roots?: PluginDiscoveryRoots,
): DiscoveredPluginsSnapshot {
  return {
    plugins: discoverPluginsWithSpecs(registry, roots).map((item) => item.summary),
    scannedAt: new Date().toISOString(),
  };
}
