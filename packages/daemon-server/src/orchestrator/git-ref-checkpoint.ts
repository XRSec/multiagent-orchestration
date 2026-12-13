/**
 * Purpose: Non-intrusive hidden Git-ref checkpointing, turn diffing, targeted file restore, and bounded ref pruning.
 * Context: Uses temporary GIT_INDEX_FILE in os.tmpdir() so .git/index, HEAD, branches, and working tree are never mutated by snapshots.
 * Exports/Usage: Export MAX_CHECKPOINT_REFS_PER_CONV, sanitizeCheckpointSegment, buildHiddenCheckpointRef, captureHiddenGitCheckpoint, diffHiddenGitCheckpoint, listHiddenGitCheckpointChanges, previewRestoreFromHiddenGitCheckpoint, restoreFilesFromHiddenGitCheckpoint, and pruneHiddenGitCheckpoints.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, node:crypto, node:fs, node:os, node:path, and ./git-checkpoint-rollback-guard.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  executeGuardedCheckpointRestore,
  previewRestoreFromHiddenGitCheckpoint,
  runGitCommand as runGit,
  type GuardedRestoreResult,
  type PreviewRestoreResult,
  type RestoreCheckpointOptions,
  type RestoreConflict,
  type RestoreConflictReason,
} from './git-checkpoint-rollback-guard.ts';

export {
  previewRestoreFromHiddenGitCheckpoint,
  type GuardedRestoreResult,
  type PreviewRestoreResult,
  type RestoreCheckpointOptions,
  type RestoreConflict,
  type RestoreConflictReason,
};

export const MAX_CHECKPOINT_REFS_PER_CONV = 40;
const REF_PREFIX = 'refs/mbot/checkpoints';

export type CheckpointPhase = 'pre' | 'post';

export interface CaptureHiddenGitCheckpointInput {
  readonly repoRoot: string;
  readonly conversationId: string;
  readonly userMessageId: string;
  readonly phase: CheckpointPhase;
}

export interface CaptureHiddenGitCheckpointResult {
  readonly ok: boolean;
  readonly refName: string;
  readonly treeSha: string | null;
  readonly error?: string;
}

export type HiddenCheckpointRestoreResult = GuardedRestoreResult;

export interface HiddenCheckpointChange {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted';
}

export function sanitizeCheckpointSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+|\.+$/g, '') || 'default';
}

export function buildHiddenCheckpointRef(
  conversationId: string,
  userMessageId: string,
  phase: CheckpointPhase,
): string {
  return `${REF_PREFIX}/${sanitizeCheckpointSegment(conversationId)}/${sanitizeCheckpointSegment(userMessageId)}-${phase}`;
}

async function buildWorktreeTreeSha(repoRoot: string): Promise<{ ok: boolean; treeSha: string | null; error?: string }> {
  const tmpIdx = path.join(os.tmpdir(), `mbot-idx-${randomUUID()}`);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    const headCheck = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headCheck.ok) {
      const readRes = await runGit(repoRoot, ['read-tree', 'HEAD'], env);
      if (!readRes.ok) return { ok: false, treeSha: null, error: readRes.stderr };
    }
    const addRes = await runGit(repoRoot, ['add', '-A', '--', '.'], env);
    if (!addRes.ok) return { ok: false, treeSha: null, error: addRes.stderr };
    const writeRes = await runGit(repoRoot, ['write-tree'], env);
    if (!writeRes.ok) return { ok: false, treeSha: null, error: writeRes.stderr };
    const treeSha = writeRes.stdout.toString('utf8').trim();
    return treeSha ? { ok: true, treeSha } : { ok: false, treeSha: null, error: 'empty_tree_sha' };
  } finally {
    fs.rmSync(tmpIdx, { force: true });
    fs.rmSync(`${tmpIdx}.lock`, { force: true });
  }
}

export async function captureHiddenGitCheckpoint(
  input: CaptureHiddenGitCheckpointInput,
): Promise<CaptureHiddenGitCheckpointResult> {
  const refName = buildHiddenCheckpointRef(input.conversationId, input.userMessageId, input.phase);
  const treeRes = await buildWorktreeTreeSha(input.repoRoot);
  if (!treeRes.ok || !treeRes.treeSha) {
    return { ok: false, refName, treeSha: null, error: treeRes.error };
  }
  const updateRes = await runGit(input.repoRoot, ['update-ref', refName, treeRes.treeSha]);
  if (!updateRes.ok) {
    return { ok: false, refName, treeSha: null, error: updateRes.stderr };
  }
  return { ok: true, refName, treeSha: treeRes.treeSha };
}

async function resolveDiffTarget(repoRoot: string, postRefOrWorktree?: string): Promise<string | null> {
  if (postRefOrWorktree && postRefOrWorktree !== 'worktree') {
    const check = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${postRefOrWorktree}^{tree}`]);
    return check.ok ? postRefOrWorktree : null;
  }
  const worktree = await buildWorktreeTreeSha(repoRoot);
  return worktree.ok ? worktree.treeSha : null;
}

export async function diffHiddenGitCheckpoint(
  repoRoot: string,
  preRef: string,
  postRefOrWorktree?: string,
): Promise<string> {
  const preCheck = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${preRef}^{tree}`]);
  if (!preCheck.ok) return '';
  const target = await resolveDiffTarget(repoRoot, postRefOrWorktree);
  if (!target) return '';
  const res = await runGit(repoRoot, ['diff', '--no-color', preRef, target]);
  return res.ok ? res.stdout.toString('utf8') : '';
}

export async function listHiddenGitCheckpointChanges(
  repoRoot: string,
  preRef: string,
  postRefOrWorktree?: string,
): Promise<HiddenCheckpointChange[] | null> {
  const preCheck = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${preRef}^{tree}`]);
  if (!preCheck.ok) return null;
  const target = await resolveDiffTarget(repoRoot, postRefOrWorktree);
  if (!target) return null;
  const res = await runGit(repoRoot, ['diff', '--name-status', '-z', '--no-renames', preRef, target]);
  if (!res.ok) return null;
  const tokens = res.stdout.toString('utf8').split('\0');
  const changes: HiddenCheckpointChange[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i]?.[0];
    const filePath = tokens[i + 1];
    if (!code || !filePath) continue;
    const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    changes.push({ path: filePath, status });
  }
  return changes;
}

export async function restoreFilesFromHiddenGitCheckpoint(
  repoRoot: string,
  preRef: string,
  targetRelPaths: readonly string[],
  options?: RestoreCheckpointOptions,
): Promise<HiddenCheckpointRestoreResult> {
  return executeGuardedCheckpointRestore({
    repoRoot,
    checkpointRef: preRef,
    targetRelPaths,
    options,
    captureSafetyRef: async () => {
      const safety = await captureHiddenGitCheckpoint({
        repoRoot,
        conversationId: options?.conversationId ?? 'restore',
        userMessageId: `pre-restore-${Date.now()}`,
        phase: 'pre',
      });
      return safety.ok ? safety.refName : undefined;
    },
  });
}

export async function pruneHiddenGitCheckpoints(
  repoRoot: string,
  conversationId: string,
  maxRefs = MAX_CHECKPOINT_REFS_PER_CONV,
): Promise<number> {
  const limit = Math.max(0, Math.floor(maxRefs));
  const convPrefix = `${REF_PREFIX}/${sanitizeCheckpointSegment(conversationId)}`;
  const listRes = await runGit(repoRoot, ['for-each-ref', '--format=%(refname)', convPrefix]);
  if (!listRes.ok) return 0;
  const refs = listRes.stdout.toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  if (refs.length <= limit) return 0;
  const gitDirRes = await runGit(repoRoot, ['rev-parse', '--git-dir']);
  const gitDirRaw = gitDirRes.ok ? gitDirRes.stdout.toString('utf8').trim() : '.git';
  const resolvedGitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(repoRoot, gitDirRaw);
  const dated = refs.map((ref) => {
    let mtimeNs = 0n;
    try { mtimeNs = fs.statSync(path.resolve(resolvedGitDir, ref), { bigint: true }).mtimeNs; } catch { mtimeNs = 0n; }
    return { ref, mtimeNs };
  });
  dated.sort((a, b) => (a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : a.ref.localeCompare(b.ref)));
  let deleted = 0;
  for (const item of dated.slice(0, dated.length - limit)) {
    const delRes = await runGit(repoRoot, ['update-ref', '-d', item.ref]);
    if (delRes.ok) deleted += 1;
  }
  return deleted;
}
