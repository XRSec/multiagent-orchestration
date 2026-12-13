/**
 * Purpose: Self-bootstrapping SQLite persistence store for first-class workspace projects.
 * Context: Persists workspace_projects in node:sqlite (WAL + busy_timeout=5000) without bloating schema.ts or sqlite-store.ts.
 * Exports/Usage: Export ProjectStore, validateProjectIcon, normalizeProjectExtraDirs, MAX_PROJECT_EXTRA_DIRS, and project record types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite (DatabaseSync), node:crypto, node:fs, node:os, node:path.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {
  isGroupDedicatedWorkspacePath,
  isHomeDirPath,
} from '../orchestrator/group-workspace-dir.ts';
import { isPathInsideRoot } from '../http/workspace-files-roots.ts';
import { toCanonicalLocalPath } from './worktree-path-folding.ts';

export const MAX_PROJECT_EXTRA_DIRS = 10;

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly extraDirs: readonly string[];
  readonly icon: string | null;
  readonly instructions: string;
  readonly worktreeEnabled: boolean;
  readonly defaultBaseBranch: string | null;
  readonly pinned: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectStoreOptions {
  readonly db?: DatabaseSync;
  readonly stateDir?: string;
  readonly dbPath?: string;
}

export interface CreateProjectRowInput {
  readonly id?: string;
  readonly name: string;
  readonly rootPath: string;
  readonly extraDirs?: readonly string[];
  readonly icon?: string | null;
  readonly instructions?: string;
  readonly worktreeEnabled?: boolean;
  readonly defaultBaseBranch?: string | null;
  readonly pinned?: boolean;
}

export interface UpdateProjectRowInput {
  readonly name?: string;
  readonly extraDirs?: readonly string[];
  readonly icon?: string | null;
  readonly instructions?: string;
  readonly worktreeEnabled?: boolean;
  readonly defaultBaseBranch?: string | null;
  readonly pinned?: boolean;
}

type SqlRow = Record<string, SQLOutputValue>;

const WORKSPACE_PROJECTS_DDL = `
CREATE TABLE IF NOT EXISTS workspace_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  extra_dirs_json TEXT NOT NULL DEFAULT '[]',
  icon TEXT DEFAULT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  worktree_enabled INTEGER NOT NULL DEFAULT 0,
  default_base_branch TEXT DEFAULT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_projects_pinned_updated
  ON workspace_projects(pinned DESC, updated_at DESC);
`;

const SYMBOL_ICON_RE = /^symbol:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_#-]{1,32}$/;
const MEDIA_ICON_RE = /^mbot-media:\/\/[A-Za-z0-9._:/-]{1,256}$/;
const TEXT_COLOR_RE = /^[A-Za-z0-9_#-]{1,32}$/;

function storeErr(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

export function validateProjectIcon(rawIcon: string | null | undefined): string | null {
  if (rawIcon === undefined || rawIcon === null) return null;
  const trimmed = rawIcon.trim();
  if (!trimmed) return null;
  if (SYMBOL_ICON_RE.test(trimmed)) return trimmed;
  if (MEDIA_ICON_RE.test(trimmed) && !trimmed.includes('..')) return trimmed;
  if (trimmed.startsWith('emoji:')) {
    const glyph = trimmed.slice('emoji:'.length).trim();
    if (glyph.length > 0 && [...glyph].length <= 4) return `emoji:${glyph}`;
  }
  if (trimmed.startsWith('text:')) {
    const parts = trimmed.split(':');
    if (parts.length === 3) {
      const chars = [...parts[1].trim()];
      if (chars.length >= 1 && chars.length <= 2 && TEXT_COLOR_RE.test(parts[2])) {
        return `text:${chars.join('')}:${parts[2]}`;
      }
    }
  }
  throw storeErr(400, 'INVALID_PROJECT_ICON', `Invalid project icon format: ${trimmed}`);
}

function validateSingleExtraDir(rawDir: string, canonicalRoot: string, stateDir?: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw storeErr(400, 'INVALID_EXTRA_DIR', 'extraDirs entry must be a non-empty path without null bytes.');
  }
  if (isHomeDirPath(trimmed)) {
    throw storeErr(400, 'INVALID_EXTRA_DIR', 'Home directory cannot be added to project extraDirs.');
  }
  const canonicalDir = toCanonicalLocalPath(trimmed);
  if (isGroupDedicatedWorkspacePath(canonicalDir, stateDir)) {
    throw storeErr(400, 'INVALID_EXTRA_DIR', 'Managed group workspace cannot be added to project extraDirs.');
  }
  if (
    canonicalDir === canonicalRoot ||
    isPathInsideRoot(canonicalRoot, canonicalDir) ||
    isPathInsideRoot(canonicalDir, canonicalRoot)
  ) {
    throw storeErr(400, 'OVERLAPPING_EXTRA_DIR', `extraDirs path overlaps with project rootPath: ${canonicalDir}`);
  }
  return canonicalDir;
}

export function normalizeProjectExtraDirs(
  rootPath: string,
  rawExtraDirs: readonly string[] | undefined,
  stateDir?: string,
): string[] {
  if (!rawExtraDirs || rawExtraDirs.length === 0) return [];
  const canonicalRoot = toCanonicalLocalPath(rootPath);
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawExtraDirs) {
    const dir = validateSingleExtraDir(raw, canonicalRoot, stateDir);
    if (seen.has(dir)) continue;
    seen.add(dir);
    normalized.push(dir);
    if (normalized.length > MAX_PROJECT_EXTRA_DIRS) {
      throw storeErr(400, 'TOO_MANY_EXTRA_DIRS', `Project extraDirs cannot exceed ${MAX_PROJECT_EXTRA_DIRS} entries.`);
    }
  }
  return normalized;
}

function parseExtraDirsJson(raw: SQLOutputValue): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function mapProjectRow(row: SqlRow): ProjectRecord {
  const rawBranch = typeof row.default_base_branch === 'string' ? row.default_base_branch : null;
  const rawIcon = typeof row.icon === 'string' ? row.icon : null;
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    extraDirs: parseExtraDirsJson(row.extra_dirs_json),
    icon: rawIcon,
    instructions: typeof row.instructions === 'string' ? row.instructions : '',
    worktreeEnabled: Number(row.worktree_enabled ?? 0) === 1,
    defaultBaseBranch: rawBranch,
    pinned: Number(row.pinned ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function isValidCreationParent(parentDir: string, rawPath: string, stateDir?: string): boolean {
  if (!parentDir || parentDir === rawPath) return false;
  if (isHomeDirPath(parentDir) || isGroupDedicatedWorkspacePath(parentDir, stateDir)) return false;
  return path.basename(parentDir) !== '.mbot-worktrees';
}

export class ProjectStore {
  readonly #options: ProjectStoreOptions;
  #db: DatabaseSync | null = null;
  #ownsDb = false;

  constructor(options: ProjectStoreOptions = {}) {
    this.#options = options;
  }

  #resolveDbPath(): string {
    if (this.#options.dbPath) return this.#options.dbPath;
    if (this.#options.stateDir) {
      return path.join(path.resolve(this.#options.stateDir), 'projects.sqlite');
    }
    return ':memory:';
  }

  #ensureDb(): DatabaseSync {
    if (this.#db && this.#db.isOpen) return this.#db;
    if (this.#options.db && this.#options.db.isOpen) {
      this.#db = this.#options.db;
      this.#ownsDb = false;
    } else {
      const dbPath = this.#resolveDbPath();
      if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      this.#db = new DatabaseSync(dbPath);
      this.#ownsDb = true;
      if (dbPath !== ':memory:') {
        this.#db.exec('PRAGMA journal_mode = WAL;');
        this.#db.exec('PRAGMA synchronous = NORMAL;');
      }
    }
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    this.#db.exec(WORKSPACE_PROJECTS_DDL);
    return this.#db;
  }

  close(): void {
    if (this.#ownsDb && this.#db && this.#db.isOpen) {
      this.#db.close();
    }
    this.#db = null;
    this.#ownsDb = false;
  }

  listProjects(): ProjectRecord[] {
    const db = this.#ensureDb();
    const rows = db
      .prepare('SELECT * FROM workspace_projects ORDER BY pinned DESC, updated_at DESC, name ASC')
      .all() as SqlRow[];
    return rows.map(mapProjectRow);
  }

  getProjectById(id: string): ProjectRecord | undefined {
    const db = this.#ensureDb();
    const row = db.prepare('SELECT * FROM workspace_projects WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapProjectRow(row) : undefined;
  }

  getProjectByRootPath(rootPath: string): ProjectRecord | undefined {
    const db = this.#ensureDb();
    const canonical = toCanonicalLocalPath(rootPath);
    const row = db.prepare('SELECT * FROM workspace_projects WHERE root_path = ?').get(canonical) as SqlRow | undefined;
    return row ? mapProjectRow(row) : undefined;
  }

  getProjectByIdOrRootPath(idOrRootPath: string): ProjectRecord | undefined {
    return this.getProjectById(idOrRootPath) ?? this.getProjectByRootPath(idOrRootPath);
  }

  createProject(input: CreateProjectRowInput): ProjectRecord {
    const db = this.#ensureDb();
    const rootPath = toCanonicalLocalPath(input.rootPath);
    const name = input.name.trim();
    if (!name) throw storeErr(400, 'VALIDATION_ERROR', 'Project name must be non-empty.');
    const extraDirs = normalizeProjectExtraDirs(rootPath, input.extraDirs, this.#options.stateDir);
    const icon = validateProjectIcon(input.icon);
    const now = new Date().toISOString();
    const id = input.id?.trim() || `proj_${randomUUID()}`;
    try {
      db.prepare(
        `INSERT INTO workspace_projects
         (id, name, root_path, extra_dirs_json, icon, instructions, worktree_enabled, default_base_branch, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, name, rootPath, JSON.stringify(extraDirs), icon, input.instructions ?? '',
        input.worktreeEnabled ? 1 : 0, input.defaultBaseBranch?.trim() || null,
        input.pinned ? 1 : 0, now, now,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg)) {
        throw storeErr(409, 'PROJECT_ALREADY_EXISTS', `Project already registered for path: ${rootPath}`);
      }
      throw err;
    }
    return this.getProjectById(id)!;
  }

  updateProject(id: string, patch: UpdateProjectRowInput): ProjectRecord {
    const existing = this.getProjectById(id);
    if (!existing) throw storeErr(404, 'NOT_FOUND', `Project not found: ${id}`);
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName) throw storeErr(400, 'VALIDATION_ERROR', 'Project name must be non-empty.');
    const nextExtraDirs = patch.extraDirs !== undefined
      ? normalizeProjectExtraDirs(existing.rootPath, patch.extraDirs, this.#options.stateDir)
      : [...existing.extraDirs];
    const nextIcon = patch.icon !== undefined ? validateProjectIcon(patch.icon) : existing.icon;
    const nextInstructions = patch.instructions !== undefined ? patch.instructions : existing.instructions;
    const nextWorktreeEnabled = patch.worktreeEnabled !== undefined ? patch.worktreeEnabled : existing.worktreeEnabled;
    const nextBranch = patch.defaultBaseBranch !== undefined
      ? (patch.defaultBaseBranch?.trim() || null)
      : existing.defaultBaseBranch;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : existing.pinned;
    const now = new Date().toISOString();

    this.#ensureDb().prepare(
      `UPDATE workspace_projects
       SET name = ?, extra_dirs_json = ?, icon = ?, instructions = ?, worktree_enabled = ?, default_base_branch = ?, pinned = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextName, JSON.stringify(nextExtraDirs), nextIcon, nextInstructions,
      nextWorktreeEnabled ? 1 : 0, nextBranch, nextPinned ? 1 : 0, now, id,
    );
    return this.getProjectById(id)!;
  }

  deleteProject(id: string): boolean {
    const res = this.#ensureDb().prepare('DELETE FROM workspace_projects WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  inferDefaultCreationRoot(recentProjectPaths: readonly string[] = [], homeDir = os.homedir()): string {
    const counts = new Map<string, number>();
    const seenRoots = new Set<string>();
    const allRoots = [...this.listProjects().map((p) => p.rootPath), ...recentProjectPaths];
    for (const raw of allRoots) {
      if (!raw || !raw.trim()) continue;
      const canonical = toCanonicalLocalPath(raw);
      if (seenRoots.has(canonical)) continue;
      seenRoots.add(canonical);
      const parent = path.dirname(canonical);
      if (!isValidCreationParent(parent, canonical, this.#options.stateDir)) continue;
      counts.set(parent, (counts.get(parent) ?? 0) + 1);
    }
    let bestDir: string | null = null;
    let bestCount = 0;
    for (const [dir, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestDir = dir;
      }
    }
    return bestDir ?? path.join(path.resolve(homeDir), 'Projects');
  }
}
