/**
 * Purpose: Safe Git checkpoint rollback guard with untracked/directory collision detection and dry-run restore preview.
 * Context: Prevents hidden-ref checkpoint restores from silently clobbering untracked files or colliding with directories (Orca #65251).
 * Exports/Usage: Export previewRestoreFromHiddenGitCheckpoint, executeGuardedCheckpointRestore, readTreeEntryMap, and conflict types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, node:child_process, node:fs, and node:path.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export type RestoreConflictReason = 'untracked_collision' | 'directory_collision' | 'invalid_path';

export interface RestoreConflict {
  readonly path: string;
  readonly reason: RestoreConflictReason;
  readonly detail: string;
}

export interface PreviewRestoreResult {
  readonly ok: boolean;
  readonly wouldRestore: string[];
  readonly conflicts: RestoreConflict[];
  readonly missingInRef: string[];
}

export interface RestoreCheckpointOptions {
  readonly forceOverwriteUntracked?: boolean;
  readonly capturePreRestoreRef?: boolean;
  readonly conversationId?: string;
}

export interface GuardedRestoreResult {
  readonly ok: boolean;
  readonly restored: string[];
  readonly failed: string[];
  readonly conflicts?: RestoreConflict[];
  readonly preRestoreRef?: string;
}

export interface TreeBlobEntry {
  readonly mode: string;
  readonly sha: string;
}

interface GitOutput {
  readonly ok: boolean;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export function runGitCommand(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<GitOutput> {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve({ ok: false, stdout: Buffer.alloc(0), stderr: 'cwd_missing' });
      return;
    }
    execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER_BYTES, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : String(stderr ?? '').trim();
      if (err) {
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: errText || err.message });
        return;
      }
      resolve({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout), stderr: errText });
    });
  });
}

export function normalizeCheckpointRelPath(rawRel: string): string {
  return rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isPathInsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function readTreeEntryMap(repoRoot: string, treeRef: string): Promise<Map<string, TreeBlobEntry> | null> {
  const res = await runGitCommand(repoRoot, ['ls-tree', '-r', '-z', treeRef]);
  if (!res.ok) return null;
  const entries = new Map<string, TreeBlobEntry>();
  for (const record of res.stdout.toString('utf8').split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) continue;
    const [mode, , sha] = record.slice(0, tabIdx).split(' ');
    const relPath = record.slice(tabIdx + 1);
    if (mode && sha && relPath) entries.set(relPath, { mode, sha });
  }
  return entries;
}

async function listGitPathsZ(repoRoot: string, args: readonly string[]): Promise<Set<string>> {
  const res = await runGitCommand(repoRoot, args);
  if (!res.ok) return new Set();
  const paths = new Set<string>();
  for (const token of res.stdout.toString('utf8').split('\0')) {
    if (token) paths.add(normalizeCheckpointRelPath(token));
  }
  return paths;
}

async function wasPathEverCommitted(repoRoot: string, relPath: string): Promise<boolean> {
  const res = await runGitCommand(repoRoot, ['log', '-1', '--format=%H', '--', relPath]);
  return res.ok && res.stdout.toString('utf8').trim().length > 0;
}

function detectDirectoryCollision(repoRoot: string, relPath: string, hasCheckpointEntry: boolean): string | null {
  const absTarget = path.resolve(repoRoot, relPath);
  if (fs.existsSync(absTarget)) {
    try {
      if (fs.lstatSync(absTarget).isDirectory()) return `Target path "${relPath}" is an existing directory on disk.`;
    } catch { return `Unable to inspect target path "${relPath}".`; }
  }
  if (!hasCheckpointEntry) return null;
  const parts = relPath.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const ancestorRel = parts.slice(0, i).join('/');
    const ancestorAbs = path.resolve(repoRoot, ancestorRel);
    if (!fs.existsSync(ancestorAbs)) continue;
    try {
      if (!fs.lstatSync(ancestorAbs).isDirectory()) return `Ancestor path "${ancestorRel}" is a file on disk blocking "${relPath}".`;
    } catch { return `Unable to inspect ancestor path "${ancestorRel}".`; }
  }
  return null;
}

interface PlanInspection {
  readonly wouldRestore: string[];
  readonly wouldDelete: Array<{ path: string; existsOnDisk: boolean }>;
  readonly untrackedCollisions: string[];
  readonly hardConflicts: RestoreConflict[];
  readonly missingInRef: string[];
}

async function inspectRestoreTargets(
  repoRoot: string,
  entries: ReadonlyMap<string, TreeBlobEntry>,
  targetRelPaths: readonly string[],
): Promise<PlanInspection> {
  const [untrackedSet, headSet] = await Promise.all([
    listGitPathsZ(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
    listGitPathsZ(repoRoot, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']),
  ]);
  const wouldRestore: string[] = [];
  const wouldDelete: Array<{ path: string; existsOnDisk: boolean }> = [];
  const untrackedCollisions: string[] = [];
  const hardConflicts: RestoreConflict[] = [];
  const missingInRef: string[] = [];

  for (const rawRel of targetRelPaths) {
    const rel = normalizeCheckpointRelPath(rawRel);
    const absPath = path.resolve(repoRoot, rel);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !isPathInsideRoot(repoRoot, absPath)) {
      hardConflicts.push({ path: rawRel, reason: 'invalid_path', detail: 'Target path is outside repository root.' });
      continue;
    }
    const entry = entries.get(rel);
    const dirErr = detectDirectoryCollision(repoRoot, rel, Boolean(entry));
    if (dirErr) {
      hardConflicts.push({ path: rel, reason: 'directory_collision', detail: dirErr });
      continue;
    }
    if (!entry) {
      missingInRef.push(rel);
      wouldDelete.push({ path: rel, existsOnDisk: fs.existsSync(absPath) });
      continue;
    }
    if (untrackedSet.has(rel) && (headSet.has(rel) || (await wasPathEverCommitted(repoRoot, rel)))) {
      untrackedCollisions.push(rel);
      continue;
    }
    wouldRestore.push(rel);
  }
  return { wouldRestore, wouldDelete, untrackedCollisions, hardConflicts, missingInRef };
}

function buildUntrackedConflicts(paths: readonly string[]): RestoreConflict[] {
  return paths.map((p) => ({
    path: p,
    reason: 'untracked_collision',
    detail: `Refusing to overwrite untracked working-tree file "${p}" without forceOverwriteUntracked.`,
  }));
}

export async function previewRestoreFromHiddenGitCheckpoint(
  repoRoot: string,
  checkpointRef: string,
  targetRelPaths: readonly string[],
): Promise<PreviewRestoreResult> {
  const refCheck = await runGitCommand(repoRoot, ['rev-parse', '--verify', '--quiet', `${checkpointRef}^{tree}`]);
  const entries = refCheck.ok ? await readTreeEntryMap(repoRoot, checkpointRef) : null;
  if (!entries) return { ok: false, wouldRestore: [], conflicts: [], missingInRef: [...targetRelPaths] };
  const plan = await inspectRestoreTargets(repoRoot, entries, targetRelPaths);
  const conflicts = [...plan.hardConflicts, ...buildUntrackedConflicts(plan.untrackedCollisions)];
  return { ok: conflicts.length === 0, wouldRestore: plan.wouldRestore, conflicts, missingInRef: plan.missingInRef };
}

async function restoreBlobToDisk(repoRoot: string, rel: string, entry: TreeBlobEntry): Promise<boolean> {
  const blobRes = await runGitCommand(repoRoot, ['cat-file', 'blob', entry.sha]);
  if (!blobRes.ok) return false;
  const absPath = path.resolve(repoRoot, rel);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, blobRes.stdout);
  if ((Number.parseInt(entry.mode, 8) & 0o111) !== 0) {
    try { fs.chmodSync(absPath, 0o755); } catch { /* Best-effort executable bit. */ }
  }
  return true;
}

export async function executeGuardedCheckpointRestore(params: {
  repoRoot: string;
  checkpointRef: string;
  targetRelPaths: readonly string[];
  options?: RestoreCheckpointOptions;
  captureSafetyRef?: () => Promise<string | undefined>;
}): Promise<GuardedRestoreResult> {
  const { repoRoot, checkpointRef, targetRelPaths, options, captureSafetyRef } = params;
  const refCheck = await runGitCommand(repoRoot, ['rev-parse', '--verify', '--quiet', `${checkpointRef}^{tree}`]);
  const entries = refCheck.ok ? await readTreeEntryMap(repoRoot, checkpointRef) : null;
  if (!entries) return { ok: false, restored: [], failed: [...targetRelPaths] };

  const plan = await inspectRestoreTargets(repoRoot, entries, targetRelPaths);
  const allowUntracked = options?.forceOverwriteUntracked === true;
  const writeTargets = allowUntracked ? [...plan.wouldRestore, ...plan.untrackedCollisions] : plan.wouldRestore;
  const activeConflicts = allowUntracked
    ? [...plan.hardConflicts]
    : [...plan.hardConflicts, ...buildUntrackedConflicts(plan.untrackedCollisions)];

  let preRestoreRef: string | undefined;
  const hasMutation = writeTargets.length > 0 || plan.wouldDelete.some((d) => d.existsOnDisk);
  if (options?.capturePreRestoreRef && hasMutation && captureSafetyRef) {
    preRestoreRef = await captureSafetyRef();
  }

  const restored: string[] = [];
  const failed = activeConflicts.map((c) => c.path);
  for (const rel of writeTargets) {
    const entry = entries.get(rel);
    if (!entry || !(await restoreBlobToDisk(repoRoot, rel, entry))) failed.push(rel);
    else restored.push(rel);
  }
  for (const item of plan.wouldDelete) {
    fs.rmSync(path.resolve(repoRoot, item.path), { force: true });
    restored.push(item.path);
  }
  return {
    ok: failed.length === 0,
    restored,
    failed,
    ...(activeConflicts.length > 0 ? { conflicts: activeConflicts } : {}),
    ...(preRestoreRef ? { preRestoreRef } : {}),
  };
}
