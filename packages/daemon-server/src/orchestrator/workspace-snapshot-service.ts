/**
 * Purpose: Safe read-only Git/file pre-turn workspace snapshotter, diff previewer, and targeted file restorer for T12 Rewind.
 * Context: Captures pre-turn dirty/untracked text files (<= 512KB) without mutating Git index/commits and restores only turn-affected files.
 * Exports/Usage: Export WorkspaceSnapshotService and extractTouchedFilesFromMessages from './workspace-snapshot-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:child_process, node:fs, ../contracts.ts, and ../db/turn-snapshot-store.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessageRecord, RewindAffectedFile } from '../contracts.ts';
import type {
  SnapshotDirtyFileEntry,
  SnapshotDirtyFileStatus,
  TurnFileSnapshotRecord,
  TurnSnapshotStore,
} from '../db/turn-snapshot-store.ts';
import {
  captureHiddenGitCheckpoint, listHiddenGitCheckpointChanges, previewRestoreFromHiddenGitCheckpoint,
  pruneHiddenGitCheckpoints, restoreFilesFromHiddenGitCheckpoint, type GuardedRestoreResult,
  type PreviewRestoreResult, type RestoreCheckpointOptions, type RestoreConflict, type RestoreConflictReason,
} from './git-ref-checkpoint.ts';
import { expandTildeDir, isGroupDedicatedWorkspacePath } from './group-workspace-dir.ts';

export type { GuardedRestoreResult, PreviewRestoreResult, RestoreCheckpointOptions, RestoreConflict, RestoreConflictReason };

const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 200;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '.mbot']);
const WRITE_TOOL_RE = /(?:write|edit|create|patch|replace|delete|remove|move|rename|multi_edit)/i;

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: Buffer;
}

interface RestoreFileOp {
  readonly displayPath: string;
  readonly absPath: string;
  readonly action: 'write' | 'delete';
  readonly content?: Buffer;
}

function runGit(cwd: string, args: readonly string[]): Promise<GitExecResult> {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve({ ok: false, stdout: Buffer.alloc(0) });
      return;
    }
    execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER_BYTES }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, stdout: Buffer.alloc(0) });
        return;
      }
      resolve({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) });
    });
  });
}

function toPosixRelPath(baseDir: string, targetPath: string): string {
  return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

function isPathInside(rootDir: string, targetPath: string): boolean {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function shouldIgnoreRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) return true;
  return normalized.split('/').some((seg) => IGNORED_SEGMENTS.has(seg));
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function parsePorcelainZEntries(buf: Buffer): Array<{ path: string; status: SnapshotDirtyFileStatus }> {
  const raw = buf.toString('utf8');
  if (!raw) return [];
  const tokens = raw.split('\0');
  const results: Array<{ path: string; status: SnapshotDirtyFileStatus }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1];
      i += 1;
      results.push({ path: filePath, status: 'added' });
      if (x === 'R' && origPath) results.push({ path: origPath, status: 'deleted' });
    } else if (x === '?' && y === '?') {
      results.push({ path: filePath, status: 'untracked' });
    } else if (x === 'D' || y === 'D') {
      results.push({ path: filePath, status: 'deleted' });
    } else if (x === 'A') {
      results.push({ path: filePath, status: 'added' });
    } else {
      results.push({ path: filePath, status: 'modified' });
    }
  }
  return results;
}

function resolveRealCwd(cwd: string): string {
  const abs = path.resolve(cwd);
  if (!fs.existsSync(abs)) return abs;
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

async function resolveGitRepoRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) return null;
  const top = res.stdout.toString('utf8').trim();
  return top ? resolveRealCwd(top) : null;
}

async function resolveGitHeadSha(repoRoot: string): Promise<string | null> {
  const res = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!res.ok) return null;
  const sha = res.stdout.toString('utf8').trim();
  return sha || null;
}

async function readGitBlob(repoRoot: string, sha: string, repoRelPath: string): Promise<Buffer | null> {
  const res = await runGit(repoRoot, ['show', `${sha}:${repoRelPath}`]);
  return res.ok ? res.stdout : null;
}

async function readGitStatusEntries(repoRoot: string, cwd: string): Promise<Array<{ path: string; status: SnapshotDirtyFileStatus }>> {
  const relCwd = path.relative(repoRoot, path.resolve(cwd));
  const pathSpec = relCwd && !relCwd.startsWith('..') ? relCwd : '.';
  const res = await runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', pathSpec]);
  if (!res.ok) return [];
  return parsePorcelainZEntries(res.stdout);
}

async function readCommittedPathsSince(repoRoot: string, baseSha: string, cwd: string): Promise<string[]> {
  const relCwd = path.relative(repoRoot, path.resolve(cwd));
  const pathSpec = relCwd && !relCwd.startsWith('..') ? relCwd : '.';
  const res = await runGit(repoRoot, ['diff', '--name-only', '-z', baseSha, 'HEAD', '--', pathSpec]);
  if (!res.ok) return [];
  return res.stdout.toString('utf8').split('\0').filter(Boolean);
}

function readDirtySnapshotEntry(absPath: string, repoRelPath: string, status: SnapshotDirtyFileStatus): SnapshotDirtyFileEntry {
  if (!fs.existsSync(absPath)) return { path: repoRelPath, status: 'deleted', contentBase64: null };
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile()) return { path: repoRelPath, status, contentBase64: null, skippedReason: 'unreadable' };
    if (stat.size > MAX_SNAPSHOT_FILE_BYTES) return { path: repoRelPath, status, contentBase64: null, skippedReason: 'too_large' };
    const buf = fs.readFileSync(absPath);
    if (isBinaryBuffer(buf)) return { path: repoRelPath, status, contentBase64: null, skippedReason: 'binary' };
    return { path: repoRelPath, status, contentBase64: buf.toString('base64') };
  } catch {
    return { path: repoRelPath, status, contentBase64: null, skippedReason: 'unreadable' };
  }
}

function readCurrentDiskFile(absPath: string): { exists: boolean; content: Buffer | null } {
  if (!fs.existsSync(absPath)) return { exists: false, content: null };
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile()) return { exists: false, content: null };
    return { exists: true, content: fs.readFileSync(absPath) };
  } catch {
    return { exists: false, content: null };
  }
}

export function extractTouchedFilesFromMessages(messages: readonly ChatMessageRecord[], cwd: string): string[] {
  const files = new Set<string>();
  for (const msg of messages) {
    const meta = msg.meta as { trajectory?: { toolCalls?: Array<{ toolName?: string; arguments?: Record<string, unknown> }> } } | undefined;
    const calls = meta?.trajectory?.toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!call?.toolName || !WRITE_TOOL_RE.test(call.toolName)) continue;
      const args = call.arguments;
      const raw = args?.path ?? args?.file ?? args?.file_path ?? args?.TargetFile;
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const abs = path.isAbsolute(raw.trim()) ? path.resolve(raw.trim()) : path.resolve(cwd, raw.trim());
      if (isPathInside(cwd, abs)) files.add(toPosixRelPath(cwd, abs));
    }
  }
  return [...files];
}

export class WorkspaceSnapshotService {
  readonly #snapshotStore: TurnSnapshotStore;

  constructor(snapshotStore: TurnSnapshotStore) {
    this.#snapshotStore = snapshotStore;
  }

  async isGitWorkspace(cwd: string): Promise<boolean> {
    return (await resolveGitRepoRoot(cwd)) !== null;
  }

  async capturePreTurnSnapshot(input: {
    conversationId: string;
    threadId: string | null;
    userMessageId: string;
    messageRowId: number;
    cwd: string;
    extraDirs?: readonly string[];
  }): Promise<TurnFileSnapshotRecord> {
    const { resolvedCwd, effectiveCwd, repoRoot } = await this.resolveCaptureTarget(input.cwd, input.extraDirs);
    if (!repoRoot) {
      return this.#snapshotStore.saveSnapshot({
        ...input, cwd: resolvedCwd, repoRoot: null, isGit: false, gitHeadSha: null, gitRef: null, gitRepoRoot: null, dirtyFiles: [],
      });
    }
    const gitHeadSha = await resolveGitHeadSha(repoRoot);
    const dirtyFiles = await this.collectDirtySnapshotEntries(repoRoot, effectiveCwd);
    const cp = await captureHiddenGitCheckpoint({
      repoRoot, conversationId: input.conversationId, userMessageId: input.userMessageId, phase: 'pre',
    });
    if (cp.ok) void pruneHiddenGitCheckpoints(repoRoot, input.conversationId).catch(() => {});
    return this.#snapshotStore.saveSnapshot({
      ...input, cwd: effectiveCwd, repoRoot, isGit: true, gitHeadSha,
      gitRef: cp.ok ? cp.refName : null, gitRepoRoot: cp.ok ? repoRoot : null, dirtyFiles,
    });
  }

  private async resolveCaptureTarget(
    cwd: string,
    extraDirs?: readonly string[],
  ): Promise<{ resolvedCwd: string; effectiveCwd: string; repoRoot: string | null }> {
    const resolvedCwd = resolveRealCwd(cwd);
    const directRepo = await resolveGitRepoRoot(resolvedCwd);
    if (directRepo) return { resolvedCwd, effectiveCwd: resolvedCwd, repoRoot: directRepo };
    if (!isGroupDedicatedWorkspacePath(resolvedCwd) || !extraDirs?.length) {
      return { resolvedCwd, effectiveCwd: resolvedCwd, repoRoot: null };
    }
    const firstExtra = extraDirs[0]?.trim();
    if (!firstExtra) return { resolvedCwd, effectiveCwd: resolvedCwd, repoRoot: null };
    const extraPath = resolveRealCwd(expandTildeDir(firstExtra));
    const extraRepo = await resolveGitRepoRoot(extraPath);
    return extraRepo
      ? { resolvedCwd, effectiveCwd: extraPath, repoRoot: extraRepo }
      : { resolvedCwd, effectiveCwd: resolvedCwd, repoRoot: null };
  }

  private async collectDirtySnapshotEntries(repoRoot: string, scopeCwd: string): Promise<SnapshotDirtyFileEntry[]> {
    const statusEntries = await readGitStatusEntries(repoRoot, scopeCwd);
    const dirtyFiles: SnapshotDirtyFileEntry[] = [];
    const seen = new Set<string>();
    let capturedBytes = 0;
    for (const entry of statusEntries) {
      if (seen.has(entry.path) || shouldIgnoreRelPath(entry.path)) continue;
      const absPath = path.resolve(repoRoot, entry.path);
      if (!isPathInside(scopeCwd, absPath)) continue;
      seen.add(entry.path);
      if (dirtyFiles.length >= MAX_SNAPSHOT_FILES || capturedBytes >= MAX_SNAPSHOT_TOTAL_BYTES) {
        dirtyFiles.push({ path: entry.path, status: entry.status, contentBase64: null, skippedReason: 'too_large' });
        continue;
      }
      const item = readDirtySnapshotEntry(absPath, entry.path, entry.status);
      if (item.contentBase64) capturedBytes += item.contentBase64.length;
      dirtyFiles.push(item);
    }
    return dirtyFiles;
  }

  private resolveSnapshotScopeCwd(cwd: string, snapshot: TurnFileSnapshotRecord, repoRoot: string): string {
    const resolvedCwd = resolveRealCwd(cwd);
    if (isGroupDedicatedWorkspacePath(resolvedCwd)) {
      return resolveRealCwd(snapshot.gitRepoRoot ?? snapshot.repoRoot ?? snapshot.cwd ?? repoRoot);
    }
    return resolvedCwd;
  }

  private async computeGitRefRestorePlan(
    repoRoot: string,
    scopeCwd: string,
    gitRef: string,
  ): Promise<{ affectedFiles: RewindAffectedFile[]; operations: RestoreFileOp[] } | null> {
    const changes = await listHiddenGitCheckpointChanges(repoRoot, gitRef);
    if (changes === null) return null;
    const affectedFiles: RewindAffectedFile[] = [];
    const operations: RestoreFileOp[] = [];
    for (const change of changes) {
      if (shouldIgnoreRelPath(change.path)) continue;
      const absPath = path.resolve(repoRoot, change.path);
      if (!isPathInside(scopeCwd, absPath)) continue;
      const displayPath = toPosixRelPath(scopeCwd, absPath);
      affectedFiles.push({ path: displayPath, status: change.status });
      operations.push({ displayPath, absPath, action: change.status === 'added' ? 'delete' : 'write' });
    }
    affectedFiles.sort((a, b) => a.path.localeCompare(b.path));
    operations.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    return { affectedFiles, operations };
  }

  async computeRestorePlan(cwd: string, snapshot: TurnFileSnapshotRecord): Promise<{ affectedFiles: RewindAffectedFile[]; operations: RestoreFileOp[] }> {
    const ctx = await this.resolveSnapshotContext(cwd, snapshot);
    if (!ctx) return { affectedFiles: [], operations: [] };
    if (snapshot.gitRef) {
      const gitPlan = await this.computeGitRefRestorePlan(ctx.repoRoot, ctx.scopeCwd, snapshot.gitRef);
      if (gitPlan) return gitPlan;
    }
    const candidates = await this.collectCandidateRepoPaths(ctx.repoRoot, ctx.scopeCwd, snapshot);
    const preDirtyMap = new Map(snapshot.dirtyFiles.map((d) => [d.path, d]));
    const affectedFiles: RewindAffectedFile[] = [];
    const operations: RestoreFileOp[] = [];
    for (const repoRelPath of candidates) {
      const diff = await this.diffSingleCandidate(ctx.repoRoot, ctx.scopeCwd, snapshot.gitHeadSha, preDirtyMap.get(repoRelPath), repoRelPath);
      if (!diff) continue;
      affectedFiles.push(diff.affected);
      operations.push(diff.operation);
    }
    affectedFiles.sort((a, b) => a.path.localeCompare(b.path));
    operations.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    return { affectedFiles, operations };
  }

  private async resolveSnapshotContext(cwd: string, snapshot: TurnFileSnapshotRecord): Promise<{ repoRoot: string; scopeCwd: string } | null> {
    const resolvedCwd = resolveRealCwd(cwd);
    const rawRoot = snapshot.gitRepoRoot ?? snapshot.repoRoot;
    const repoRoot = rawRoot ? resolveRealCwd(rawRoot) : await resolveGitRepoRoot(resolvedCwd);
    if (!snapshot.isGit || !repoRoot) return null;
    return { repoRoot, scopeCwd: this.resolveSnapshotScopeCwd(cwd, snapshot, repoRoot) };
  }

  async previewRestore(cwd: string, snapshot: TurnFileSnapshotRecord): Promise<PreviewRestoreResult> {
    const ctx = await this.resolveSnapshotContext(cwd, snapshot);
    if (!ctx) return { ok: true, wouldRestore: [], conflicts: [], missingInRef: [] };
    const { operations } = await this.computeRestorePlan(cwd, snapshot);
    const scopedOps = operations.filter((op) => isPathInside(ctx.scopeCwd, op.absPath) && isPathInside(ctx.repoRoot, op.absPath));
    if (snapshot.gitRef && scopedOps.every((op) => op.content === undefined)) {
      const relPaths = scopedOps.map((op) => toPosixRelPath(ctx.repoRoot, op.absPath));
      return previewRestoreFromHiddenGitCheckpoint(ctx.repoRoot, snapshot.gitRef, relPaths);
    }
    return { ok: true, wouldRestore: scopedOps.map((op) => op.displayPath), conflicts: [], missingInRef: [] };
  }

  async restoreFromSnapshotGuarded(
    cwd: string,
    snapshot: TurnFileSnapshotRecord,
    options?: RestoreCheckpointOptions,
  ): Promise<GuardedRestoreResult> {
    const ctx = await this.resolveSnapshotContext(cwd, snapshot);
    if (!ctx) return { ok: true, restored: [], failed: [] };
    const { operations } = await this.computeRestorePlan(cwd, snapshot);
    if (snapshot.gitRef && operations.every((op) => op.content === undefined)) {
      const scoped = operations.filter((op) => isPathInside(ctx.scopeCwd, op.absPath) && isPathInside(ctx.repoRoot, op.absPath));
      const relPaths = scoped.map((op) => toPosixRelPath(ctx.repoRoot, op.absPath));
      const gitRes = await restoreFilesFromHiddenGitCheckpoint(ctx.repoRoot, snapshot.gitRef, relPaths, {
        conversationId: snapshot.conversationId,
        ...options,
      });
      const restoredSet = new Set(gitRes.restored);
      const failedSet = new Set(gitRes.failed);
      return {
        ...gitRes,
        restored: scoped.filter((op) => restoredSet.has(toPosixRelPath(ctx.repoRoot, op.absPath))).map((op) => op.displayPath),
        failed: scoped.filter((op) => failedSet.has(toPosixRelPath(ctx.repoRoot, op.absPath))).map((op) => op.displayPath),
      };
    }
    const restored: string[] = [];
    for (const op of operations) {
      if (!isPathInside(ctx.scopeCwd, op.absPath)) continue;
      if (op.action === 'delete') {
        fs.rmSync(op.absPath, { force: true });
      } else if (op.content !== undefined) {
        fs.mkdirSync(path.dirname(op.absPath), { recursive: true });
        fs.writeFileSync(op.absPath, op.content);
      }
      restored.push(op.displayPath);
    }
    return { ok: true, restored, failed: [] };
  }

  async restoreFromSnapshot(cwd: string, snapshot: TurnFileSnapshotRecord, options?: RestoreCheckpointOptions): Promise<string[]> {
    return (await this.restoreFromSnapshotGuarded(cwd, snapshot, options)).restored;
  }

  private async collectCandidateRepoPaths(repoRoot: string, resolvedCwd: string, snapshot: TurnFileSnapshotRecord): Promise<Set<string>> {
    const candidates = new Set<string>();
    for (const d of snapshot.dirtyFiles) candidates.add(d.path);
    for (const entry of await readGitStatusEntries(repoRoot, resolvedCwd)) candidates.add(entry.path);
    if (snapshot.gitHeadSha) {
      const headNow = await resolveGitHeadSha(repoRoot);
      if (headNow && headNow !== snapshot.gitHeadSha) {
        for (const p of await readCommittedPathsSince(repoRoot, snapshot.gitHeadSha, resolvedCwd)) candidates.add(p);
      }
    }
    return candidates;
  }

  private async diffSingleCandidate(
    repoRoot: string,
    resolvedCwd: string,
    gitHeadSha: string | null,
    preDirty: SnapshotDirtyFileEntry | undefined,
    repoRelPath: string,
  ): Promise<{ affected: RewindAffectedFile; operation: RestoreFileOp } | null> {
    if (shouldIgnoreRelPath(repoRelPath)) return null;
    const absPath = path.resolve(repoRoot, repoRelPath);
    if (!isPathInside(resolvedCwd, absPath)) return null;
    if (preDirty?.skippedReason) return null;

    const preBuf = preDirty
      ? (preDirty.status === 'deleted' || preDirty.contentBase64 === null ? null : Buffer.from(preDirty.contentBase64, 'base64'))
      : (gitHeadSha ? await readGitBlob(repoRoot, gitHeadSha, repoRelPath) : null);
    const cur = readCurrentDiskFile(absPath);
    const displayPath = toPosixRelPath(resolvedCwd, absPath);

    if (preBuf === null && !cur.exists) return null;
    if (preBuf !== null && cur.content !== null && Buffer.compare(preBuf, cur.content) === 0) return null;
    if (preBuf === null && cur.exists) {
      return { affected: { path: displayPath, status: 'added' }, operation: { displayPath, absPath, action: 'delete' } };
    }
    if (preBuf !== null && !cur.exists) {
      return { affected: { path: displayPath, status: 'deleted' }, operation: { displayPath, absPath, action: 'write', content: preBuf } };
    }
    return { affected: { path: displayPath, status: 'modified' }, operation: { displayPath, absPath, action: 'write', content: preBuf! } };
  }
}
