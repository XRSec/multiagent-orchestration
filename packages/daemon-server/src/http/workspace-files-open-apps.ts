/**
 * Purpose: Safe static-allowlist detection and shell-free local app launching for workspace files.
 * Context: Powers GET /api/files/open-apps and POST /api/files/open on loopback requests across macOS, Windows, and Linux.
 * Exports/Usage: Export OpenWithAppCategory, OpenWithAppOption, detectInstalledOpenApps, launchFileWithSystem, and clearOpenAppsCache.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:child_process, node:fs, node:os, node:path, ./workspace-files-roots.ts.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { httpErr } from './workspace-files-roots.ts';

export type OpenWithAppCategory = 'editor' | 'markdown' | 'viewer' | 'browser';
export type OpenWithMode = 'default' | 'reveal' | 'app';

export interface OpenWithAppOption {
  id: string;
  name: string;
  category: OpenWithAppCategory;
  recommended?: boolean;
}

export type AppProbeFn = (targetPath: string) => Promise<boolean>;
export type CommandExecutorFn = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; detachGui?: boolean },
) => Promise<void>;

type FileRankGroup = 'markdown' | 'code' | 'web' | 'media' | 'sheet' | 'doc' | 'other';

interface CatalogAppEntry {
  readonly id: string;
  readonly name: string;
  readonly category: OpenWithAppCategory;
  readonly rankGroups: readonly FileRankGroup[];
  readonly darwin?: readonly string[];
  readonly win32?: readonly string[];
  readonly linux?: readonly string[];
}

interface ResolvedInstalledApp {
  readonly entry: CatalogAppEntry;
  readonly resolvedPath: string;
}

const CACHE_TTL_MS = 60_000;
const LAUNCH_TIMEOUT_MS = 5_000;

const APP_CATALOG: readonly CatalogAppEntry[] = [
  { id: 'typora', name: 'Typora', category: 'markdown', rankGroups: ['markdown'], darwin: ['Typora.app'] },
  { id: 'obsidian', name: 'Obsidian', category: 'markdown', rankGroups: ['markdown'], darwin: ['Obsidian.app'] },
  { id: 'markedit', name: 'MarkEdit', category: 'markdown', rankGroups: ['markdown'], darwin: ['MarkEdit.app'] },
  { id: 'marktext', name: 'MarkText', category: 'markdown', rankGroups: ['markdown'], darwin: ['MarkText.app'] },
  { id: 'ia-writer', name: 'iA Writer', category: 'markdown', rankGroups: ['markdown'], darwin: ['iA Writer.app'] },
  { id: 'macdown', name: 'MacDown', category: 'markdown', rankGroups: ['markdown'], darwin: ['MacDown.app'] },
  { id: 'mweb', name: 'MWeb Pro', category: 'markdown', rankGroups: ['markdown'], darwin: ['MWeb Pro.app', 'MWeb.app'] },
  { id: 'cursor', name: 'Cursor', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], darwin: ['Cursor.app'], win32: ['LOCALAPPDATA/Programs/cursor/Cursor.exe'], linux: ['/usr/bin/cursor', '/usr/local/bin/cursor'] },
  { id: 'vscode', name: 'Visual Studio Code', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], darwin: ['Visual Studio Code.app'], win32: ['LOCALAPPDATA/Programs/Microsoft VS Code/Code.exe', 'PROGRAMFILES/Microsoft VS Code/Code.exe'], linux: ['/usr/bin/code', '/usr/local/bin/code', '/snap/bin/code'] },
  { id: 'antigravity', name: 'Antigravity', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['Antigravity.app'] },
  { id: 'windsurf', name: 'Windsurf', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['Windsurf.app'] },
  { id: 'zed', name: 'Zed', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['Zed.app'] },
  { id: 'sublime-text', name: 'Sublime Text', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], darwin: ['Sublime Text.app'], win32: ['PROGRAMFILES/Sublime Text/sublime_text.exe', 'PROGRAMFILES/Sublime Text 3/sublime_text.exe'], linux: ['/usr/bin/subl', '/opt/sublime_text/sublime_text'] },
  { id: 'trae', name: 'Trae', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['Trae.app'] },
  { id: 'coteditor', name: 'CotEditor', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], darwin: ['CotEditor.app'] },
  { id: 'bbedit', name: 'BBEdit', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['BBEdit.app'] },
  { id: 'textedit', name: 'TextEdit', category: 'editor', rankGroups: ['markdown', 'code', 'doc'], darwin: ['TextEdit.app'] },
  { id: 'notepad-plus-plus', name: 'Notepad++', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], win32: ['PROGRAMFILES/Notepad++/notepad++.exe', 'PROGRAMFILESX86/Notepad++/notepad++.exe'] },
  { id: 'gedit', name: 'gedit', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], linux: ['/usr/bin/gedit'] },
  { id: 'kate', name: 'Kate', category: 'editor', rankGroups: ['markdown', 'code', 'web', 'sheet'], linux: ['/usr/bin/kate'] },
  { id: 'xcode', name: 'Xcode', category: 'editor', rankGroups: ['code'], darwin: ['Xcode.app'] },
  { id: 'intellij-idea', name: 'IntelliJ IDEA', category: 'editor', rankGroups: ['code'], darwin: ['IntelliJ IDEA.app', 'IntelliJ IDEA CE.app'] },
  { id: 'webstorm', name: 'WebStorm', category: 'editor', rankGroups: ['code', 'web'], darwin: ['WebStorm.app'] },
  { id: 'pycharm', name: 'PyCharm', category: 'editor', rankGroups: ['code'], darwin: ['PyCharm.app', 'PyCharm CE.app'] },
  { id: 'android-studio', name: 'Android Studio', category: 'editor', rankGroups: ['code'], darwin: ['Android Studio.app'] },
  { id: 'nova', name: 'Nova', category: 'editor', rankGroups: ['markdown', 'code', 'web'], darwin: ['Nova.app'] },
  { id: 'preview', name: 'Preview', category: 'viewer', rankGroups: ['media'], darwin: ['Preview.app'] },
  { id: 'microsoft-excel', name: 'Microsoft Excel', category: 'viewer', rankGroups: ['sheet'], darwin: ['Microsoft Excel.app'] },
  { id: 'numbers', name: 'Numbers', category: 'viewer', rankGroups: ['sheet'], darwin: ['Numbers.app'] },
  { id: 'microsoft-word', name: 'Microsoft Word', category: 'viewer', rankGroups: ['doc'], darwin: ['Microsoft Word.app'] },
  { id: 'pages', name: 'Pages', category: 'viewer', rankGroups: ['doc'], darwin: ['Pages.app'] },
  { id: 'google-chrome', name: 'Google Chrome', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Google Chrome.app'], win32: ['PROGRAMFILES/Google/Chrome/Application/chrome.exe', 'LOCALAPPDATA/Google/Chrome/Application/chrome.exe'], linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'] },
  { id: 'safari', name: 'Safari', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Safari.app'] },
  { id: 'arc', name: 'Arc', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Arc.app'] },
  { id: 'dia', name: 'Dia', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Dia.app'] },
  { id: 'firefox', name: 'Firefox', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Firefox.app'], win32: ['PROGRAMFILES/Mozilla Firefox/firefox.exe'], linux: ['/usr/bin/firefox', '/snap/bin/firefox'] },
  { id: 'microsoft-edge', name: 'Microsoft Edge', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Microsoft Edge.app'], win32: ['PROGRAMFILESX86/Microsoft/Edge/Application/msedge.exe', 'PROGRAMFILES/Microsoft/Edge/Application/msedge.exe'], linux: ['/usr/bin/microsoft-edge'] },
  { id: 'brave-browser', name: 'Brave Browser', category: 'browser', rankGroups: ['web', 'media'], darwin: ['Brave Browser.app'] },
];

const EXT_RANK_GROUP: Record<string, FileRankGroup> = {
  '.md': 'markdown', '.mdx': 'markdown', '.markdown': 'markdown',
  '.html': 'web', '.htm': 'web', '.svg': 'web',
  '.png': 'media', '.jpg': 'media', '.jpeg': 'media', '.gif': 'media',
  '.webp': 'media', '.bmp': 'media', '.ico': 'media', '.avif': 'media', '.pdf': 'media',
  '.csv': 'sheet', '.tsv': 'sheet', '.xlsx': 'sheet', '.xls': 'sheet',
  '.doc': 'doc', '.docx': 'doc', '.rtf': 'doc', '.pages': 'doc',
};

const CODE_EXTS = new Set([
  '.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx',
  '.json', '.jsonc', '.yaml', '.yml', '.toml', '.xml', '.css', '.scss', '.less',
  '.py', '.rs', '.go', '.java', '.rb', '.php', '.swift', '.kt', '.c', '.h', '.cpp', '.hpp', '.cc',
  '.sh', '.bash', '.zsh', '.sql', '.txt', '.log', '.env', '.ini', '.conf',
]);

const installedAppsCache = new Map<NodeJS.Platform, { expiresAt: number; apps: ResolvedInstalledApp[] }>();

async function defaultProbe(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultExecutor(
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; detachGui?: boolean },
): Promise<void> {
  if (options.detachGui) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, [...args], { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    execFile(command, [...args], { shell: false, timeout: options.timeoutMs, windowsHide: true }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function getCandidatePathsForEntry(entry: CatalogAppEntry, platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    const bundles = entry.darwin ?? [];
    const dirs = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications'];
    return bundles.flatMap((bundle) => dirs.map((dir) => path.join(dir, bundle)));
  }
  if (platform === 'win32') {
    const envRoots: Record<string, string> = {
      LOCALAPPDATA: process.env.LOCALAPPDATA || 'C:\\AppData\\Local',
      PROGRAMFILES: process.env.ProgramFiles || 'C:\\Program Files',
      PROGRAMFILESX86: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    };
    return (entry.win32 ?? []).flatMap((tpl) => {
      const slashIdx = tpl.indexOf('/');
      const root = envRoots[tpl.slice(0, slashIdx)];
      return root ? [path.win32.join(root, tpl.slice(slashIdx + 1))] : [];
    });
  }
  return platform === 'linux' ? [...(entry.linux ?? [])] : [];
}

async function probeEntry(entry: CatalogAppEntry, platform: NodeJS.Platform, probe: AppProbeFn): Promise<ResolvedInstalledApp | null> {
  for (const candidate of getCandidatePathsForEntry(entry, platform)) {
    if (await probe(candidate)) return { entry, resolvedPath: candidate };
  }
  return null;
}

async function resolveInstalledApps(
  platform: NodeJS.Platform,
  probe: AppProbeFn,
  useCache: boolean,
): Promise<ResolvedInstalledApp[]> {
  const now = Date.now();
  if (useCache) {
    const cached = installedAppsCache.get(platform);
    if (cached && cached.expiresAt > now) return cached.apps;
  }
  const results = await Promise.all(APP_CATALOG.map((entry) => probeEntry(entry, platform, probe)));
  const apps = results.filter((item): item is ResolvedInstalledApp => item !== null);
  if (useCache) installedAppsCache.set(platform, { expiresAt: now + CACHE_TTL_MS, apps });
  return apps;
}

function classifyRankGroup(filePath?: string): FileRankGroup {
  if (!filePath) return 'other';
  const ext = path.extname(filePath).toLowerCase();
  if (EXT_RANK_GROUP[ext]) return EXT_RANK_GROUP[ext];
  if (CODE_EXTS.has(ext) || path.basename(filePath).toLowerCase() === 'dockerfile') return 'code';
  return 'other';
}

function scoreEntryForGroup(entry: CatalogAppEntry, group: FileRankGroup): number {
  if (group === 'other' || !entry.rankGroups.includes(group)) return 0;
  if (group === 'markdown') return entry.category === 'markdown' ? 30 : 20;
  if (group === 'web') return entry.category === 'browser' ? 30 : 20;
  if (group === 'media') return entry.category === 'viewer' ? 30 : 20;
  return 25;
}

export function clearOpenAppsCache(): void {
  installedAppsCache.clear();
}

export async function detectInstalledOpenApps(options?: {
  filePath?: string;
  platform?: NodeJS.Platform;
  probe?: AppProbeFn;
  bypassCache?: boolean;
}): Promise<OpenWithAppOption[]> {
  const platform = options?.platform ?? process.platform;
  const probe = options?.probe ?? defaultProbe;
  const useCache = !options?.probe && !options?.bypassCache;
  const installed = await resolveInstalledApps(platform, probe, useCache);
  const group = classifyRankGroup(options?.filePath);
  return installed
    .map(({ entry }, idx) => ({ entry, idx, score: scoreEntryForGroup(entry, group) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map(({ entry, score }) => ({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      ...(score > 0 ? { recommended: true } : {}),
    }));
}

function buildLaunchCommand(
  platform: NodeJS.Platform,
  mode: OpenWithMode,
  targetPath: string,
  resolvedAppPath?: string,
): { command: string; args: string[]; detachGui?: boolean } {
  if (platform === 'darwin') {
    if (mode === 'reveal') return { command: '/usr/bin/open', args: ['-R', '--', targetPath] };
    if (mode === 'app' && resolvedAppPath) return { command: '/usr/bin/open', args: ['-a', resolvedAppPath, '--', targetPath] };
    return { command: '/usr/bin/open', args: ['--', targetPath] };
  }
  if (platform === 'win32') {
    if (mode === 'reveal') return { command: 'explorer.exe', args: [`/select,${targetPath}`] };
    if (mode === 'app' && resolvedAppPath) return { command: resolvedAppPath, args: [targetPath], detachGui: true };
    return { command: 'cmd.exe', args: ['/c', 'start', '', targetPath] };
  }
  if (mode === 'reveal') return { command: 'xdg-open', args: [path.dirname(targetPath)] };
  if (mode === 'app' && resolvedAppPath) return { command: resolvedAppPath, args: [targetPath], detachGui: true };
  return { command: 'xdg-open', args: [targetPath] };
}

export async function launchFileWithSystem(input: {
  targetPath: string;
  mode: OpenWithMode;
  appId?: string;
  platform?: NodeJS.Platform;
  probe?: AppProbeFn;
  executor?: CommandExecutorFn;
  bypassCache?: boolean;
}): Promise<{ appId?: string; appName?: string }> {
  const platform = input.platform ?? process.platform;
  const probe = input.probe ?? defaultProbe;
  const executor = input.executor ?? defaultExecutor;
  let resolvedApp: ResolvedInstalledApp | undefined;
  if (input.mode === 'app') {
    const requestedId = input.appId?.trim() ?? '';
    if (!requestedId) throw httpErr(400, 'INVALID_APP_ID', 'Parameter "appId" is required when mode is "app".');
    const useCache = !input.probe && !input.bypassCache;
    const installed = await resolveInstalledApps(platform, probe, useCache);
    resolvedApp = installed.find((item) => item.entry.id === requestedId);
    if (!resolvedApp) throw httpErr(400, 'INVALID_APP_ID', `Application "${requestedId}" is not available on this system.`);
  }
  const cmd = buildLaunchCommand(platform, input.mode, input.targetPath, resolvedApp?.resolvedPath);
  try {
    await executor(cmd.command, cmd.args, { timeoutMs: LAUNCH_TIMEOUT_MS, ...(cmd.detachGui ? { detachGui: true } : {}) });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw httpErr(500, 'OPEN_FAILED', `Failed to launch file: ${detail}`);
  }
  return resolvedApp ? { appId: resolvedApp.entry.id, appName: resolvedApp.entry.name } : {};
}
