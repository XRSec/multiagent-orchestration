/**
 * Purpose: Read-only HTTP REST route builder for browsing host directories and recent project paths.
 * Context: Exposes GET /api/workspace/directories for the Web UI directory browser and remote project picker.
 * Exports/Usage: Export buildWorkspaceDirectoryRoutes, WorkspaceDirectoryEntry, and WorkspaceDirectoriesResponseData.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:os, node:path, ../contracts.ts, and ../orchestrator/group-workspace-dir.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  expandTildeDir,
  isHomeDirPath,
  isPrivateMbotManagedPath,
} from '../orchestrator/group-workspace-dir.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { buildProjectRoutes } from './project-routes.ts';
import { buildWorktreeRoutes } from './worktree-routes.ts';

export interface WorkspaceDirectoryEntry {
  readonly name: string;
  readonly path: string;
}

export interface WorkspaceDirectoriesResponseData {
  readonly path: string;
  readonly parentPath: string | null;
  readonly homePath: string;
  readonly directories: readonly WorkspaceDirectoryEntry[];
  readonly truncated: boolean;
  readonly recentDirs: readonly string[];
}

const MAX_DIRECTORY_ENTRIES = 200;
const MAX_RECENT_DIRS = 8;

function httpErr(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

function isNotFoundFsError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function resolveTargetDirectory(rawPath: string | null): string {
  if (rawPath !== null && rawPath.includes('\0')) {
    throw httpErr(400, 'INVALID_PATH', 'Query parameter "path" contains invalid null byte.');
  }
  const trimmed = rawPath?.trim() ?? '';
  return trimmed.length === 0 ? path.resolve(os.homedir()) : path.resolve(expandTildeDir(trimmed));
}

async function assertExistingDirectory(targetPath: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(targetPath);
  } catch (err) {
    if (isNotFoundFsError(err)) throw httpErr(404, 'NOT_FOUND', `Directory not found: ${targetPath}`);
    throw err;
  }
  if (!stat.isDirectory()) {
    throw httpErr(400, 'INVALID_PATH', `Path is not a directory: ${targetPath}`);
  }
}

async function isExistingDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isDirentDirectory(parentDir: string, entry: fs.Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  return isExistingDirectoryPath(path.join(parentDir, entry.name));
}

async function readChildDirectories(
  targetPath: string,
  includeHidden: boolean,
): Promise<{ directories: WorkspaceDirectoryEntry[]; truncated: boolean }> {
  const dirents = await fs.promises.readdir(targetPath, { withFileTypes: true });
  const visible = dirents.filter((entry) => includeHidden || !entry.name.startsWith('.'));
  const entries: WorkspaceDirectoryEntry[] = [];
  for (const entry of visible) {
    if (await isDirentDirectory(targetPath, entry)) {
      entries.push({ name: entry.name, path: path.join(targetPath, entry.name) });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return {
    directories: entries.slice(0, MAX_DIRECTORY_ENTRIES),
    truncated: entries.length > MAX_DIRECTORY_ENTRIES,
  };
}

function readStateDirSafely(facade: DaemonServiceFacade): string | undefined {
  try {
    return facade.getHealth().stateDir;
  } catch {
    return undefined;
  }
}

function extractConversationDirCandidates(conv: { cwd: string; meta?: Record<string, unknown> }): string[] {
  const projectDir = typeof conv.meta?.projectDir === 'string' ? [conv.meta.projectDir] : [];
  const rawExtras = conv.meta?.extraDirs;
  const extras = Array.isArray(rawExtras) ? rawExtras.filter((v): v is string => typeof v === 'string') : [];
  return [...projectDir, ...extras, conv.cwd];
}

async function collectRecentDirs(facade: DaemonServiceFacade): Promise<string[]> {
  const stateDir = readStateDirSafely(facade);
  const conversations = facade
    .listConversations()
    .filter((conv) => conv.trashedAt === null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const seen = new Set<string>();
  const recentDirs: string[] = [];
  for (const conv of conversations) {
    for (const raw of extractConversationDirCandidates(conv)) {
      const trimmed = raw.trim();
      if (!trimmed || isHomeDirPath(trimmed)) continue;
      const resolved = path.resolve(expandTildeDir(trimmed));
      if (seen.has(resolved) || isPrivateMbotManagedPath(resolved, stateDir)) continue;
      if (!(await isExistingDirectoryPath(resolved))) continue;
      seen.add(resolved);
      recentDirs.push(resolved);
      if (recentDirs.length >= MAX_RECENT_DIRS) return recentDirs;
    }
  }
  return recentDirs;
}

export function buildWorkspaceDirectoryRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/workspace/directories', async ({ res, url }) => {
      const targetPath = resolveTargetDirectory(url.searchParams.get('path'));
      await assertExistingDirectory(targetPath);
      const rawHidden = url.searchParams.get('includeHidden');
      const includeHidden = rawHidden === '1' || rawHidden === 'true';
      const [{ directories, truncated }, recentDirs] = await Promise.all([
        readChildDirectories(targetPath, includeHidden),
        collectRecentDirs(facade),
      ]);
      const parentCandidate = path.dirname(targetPath);
      const data: WorkspaceDirectoriesResponseData = {
        path: targetPath,
        parentPath: parentCandidate === targetPath ? null : parentCandidate,
        homePath: path.resolve(os.homedir()),
        directories,
        truncated,
        recentDirs,
      };
      sendJson(res, 200, { ok: true, data });
    }),
    ...buildProjectRoutes(facade, helpers),
    ...buildWorktreeRoutes(facade, helpers),
  ];
}
