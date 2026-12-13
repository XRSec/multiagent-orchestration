/**
 * Purpose: Read-only HTTP REST route builder for Git workspace diffs across uncommitted, branch, and turn scopes.
 * Context: Exposes GET /api/files/diff for web-ui Right Sidebar Diff tab with multi-root repo discovery and truncation guards.
 * Exports/Usage: Export buildWorkspaceDiffRoutes and WorkspaceDiff* types from './workspace-diff-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./settings-partner-routes.ts, ./workspace-files-roots.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DaemonServiceFacade } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { httpErr, isPathInsideRoot, resolveWorkspaceRoots } from './workspace-files-roots.ts';

const execFileAsync = promisify(execFile);

export type DiffScope = 'uncommitted' | 'branch' | 'turn';
export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
export type DiffLineKind = 'context' | 'add' | 'del';

export interface WorkspaceDiffLine { readonly kind: DiffLineKind; readonly oldLine: number | null; readonly newLine: number | null; readonly text: string; }
export interface WorkspaceDiffHunk { readonly header: string; readonly oldStart: number; readonly oldLines: number; readonly newStart: number; readonly newLines: number; readonly lines: WorkspaceDiffLine[]; }
export interface WorkspaceDiffFile { path: string; oldPath?: string; status: DiffFileStatus; additions: number; deletions: number; binary: boolean; truncated: boolean; hunks: WorkspaceDiffHunk[]; }
export interface WorkspaceDiffRepoInfo { readonly path: string; readonly name: string; readonly branch?: string; }
export interface WorkspaceDiffStats { readonly filesChanged: number; readonly additions: number; readonly deletions: number; }
export interface WorkspaceDiffResponseData {
  readonly isGitRepo: boolean; readonly repoRoot: string | null; readonly branch: string | null; readonly baseRef: string | null;
  readonly repos: readonly WorkspaceDiffRepoInfo[]; readonly scope: DiffScope; readonly stats: WorkspaceDiffStats; readonly files: readonly WorkspaceDiffFile[];
}

export const MAX_DIFF_FILE_BYTES = 512 * 1024;
export const MAX_DIFF_TOTAL_LINES = 8000;
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const BINARY_PROBE_BYTES = 8192;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const sanitizeSegment = (raw: string): string => raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+|\.+$/g, '') || 'default';
const runGit = async (cwd: string, args: readonly string[]): Promise<string> =>
  (await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: MAX_GIT_BUFFER_BYTES, timeout: GIT_TIMEOUT_MS, encoding: 'utf8' })).stdout;
const tryGit = async (cwd: string, args: readonly string[]): Promise<string | null> => {
  try { return await runGit(cwd, args); } catch { return null; }
};
const gitRefExists = async (cwd: string, ref: string): Promise<boolean> => (await tryGit(cwd, ['show-ref', '--verify', '--quiet', ref])) !== null;
const hasHeadCommit = async (cwd: string): Promise<boolean> => (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== null;
const canonicalPath = async (target: string): Promise<string> => {
  try { return await fs.promises.realpath(target); } catch { return path.resolve(target); }
};

function parseDiffScope(raw: string | null): DiffScope {
  const val = (raw ?? '').trim();
  if (!val || val === 'uncommitted') return 'uncommitted';
  if (val === 'branch' || val === 'turn') return val;
  throw httpErr(400, 'INVALID_SCOPE', `Unsupported diff scope: ${val}`);
}

async function discoverGitRepos(validRoots: readonly string[]): Promise<WorkspaceDiffRepoInfo[]> {
  const seen = new Set<string>();
  const repos: WorkspaceDiffRepoInfo[] = [];
  for (const root of validRoots) {
    const top = await tryGit(root, ['rev-parse', '--show-toplevel']);
    if (!top) continue;
    const repoPath = await canonicalPath(top.trim());
    if (!repoPath || seen.has(repoPath)) continue;
    seen.add(repoPath);
    const branch = (await tryGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || undefined;
    repos.push({ path: repoPath, name: path.basename(repoPath) || repoPath, ...(branch ? { branch } : {}) });
  }
  return repos;
}

async function selectTargetRepo(
  repos: readonly WorkspaceDiffRepoInfo[], rawRepoRoot: string | null, validRoots: readonly string[],
): Promise<WorkspaceDiffRepoInfo | null> {
  if (repos.length === 0) return null;
  const trimmed = rawRepoRoot?.trim();
  if (!trimmed) return repos[0] ?? null;
  const target = await canonicalPath(trimmed);
  const direct = repos.find((r) => r.path === target || path.resolve(r.path) === path.resolve(trimmed));
  if (direct) return direct;
  if (!validRoots.some((r) => path.resolve(r) === path.resolve(trimmed) || isPathInsideRoot(r, target))) {
    throw httpErr(400, 'INVALID_REPO_ROOT', 'Requested repoRoot is outside workspace roots.');
  }
  const top = await tryGit(target, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const repoPath = await canonicalPath(top.trim());
  const branch = (await tryGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || undefined;
  return { path: repoPath, name: path.basename(repoPath) || repoPath, ...(branch ? { branch } : {}) };
}

const unquoteGitPath = (raw: string): string => {
  const t = raw.trim();
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\(.)/g, '$1') : t;
};
const stripDiffPrefix = (raw: string, prefix: 'a/' | 'b/'): string => {
  const clean = unquoteGitPath(raw);
  return clean.startsWith(prefix) ? clean.slice(2) : clean;
};

interface DiffParseState {
  files: WorkspaceDiffFile[];
  current: WorkspaceDiffFile | null;
  hunk: WorkspaceDiffHunk | null;
  oldCursor: number;
  newCursor: number;
  fileBytes: number;
  totalLines: number;
}

function startNewDiffFile(state: DiffParseState, line: string): void {
  const rest = line.slice('diff --git '.length);
  const match = rest.match(/^("?a\/.+?"?)\s+("?b\/.+?"?)$/) ?? rest.match(/^(\S+)\s+(\S+)$/);
  const oldPath = match ? stripDiffPrefix(match[1], 'a/') : '';
  const newPath = match ? stripDiffPrefix(match[2], 'b/') : '';
  state.current = { path: newPath || oldPath, status: 'modified', additions: 0, deletions: 0, binary: false, truncated: false, hunks: [] };
  state.files.push(state.current);
  state.hunk = null;
  state.fileBytes = 0;
}

function applyHeaderPathLine(file: WorkspaceDiffFile, line: string): boolean {
  if (line.startsWith('--- ')) {
    const p = line.slice(4).trim();
    if (p !== '/dev/null' && file.status !== 'renamed') file.oldPath = stripDiffPrefix(p, 'a/');
    return true;
  }
  if (line.startsWith('+++ ')) {
    const p = line.slice(4).trim();
    if (p !== '/dev/null') file.path = stripDiffPrefix(p, 'b/');
    return true;
  }
  return false;
}

const IGNORED_META_PREFIXES = ['index ', 'similarity ', 'old mode ', 'new mode '];

function applyFileMetadataLine(file: WorkspaceDiffFile, line: string): boolean {
  if (line.startsWith('new file mode ')) { file.status = 'added'; return true; }
  if (line.startsWith('deleted file mode ')) { file.status = 'deleted'; return true; }
  if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = unquoteGitPath(line.slice(12)); return true; }
  if (line.startsWith('rename to ')) { file.status = 'renamed'; file.path = unquoteGitPath(line.slice(10)); return true; }
  if (line.startsWith('Binary files ') || line === 'GIT binary patch') { file.binary = true; file.hunks = []; return true; }
  return applyHeaderPathLine(file, line) || IGNORED_META_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function appendHunkLine(state: DiffParseState, line: string): void {
  const { current: file, hunk } = state;
  if (!file || !hunk || file.binary || line === '\\ No newline at end of file') return;
  const nextBytes = state.fileBytes + Buffer.byteLength(line, 'utf8') + 1;
  if (nextBytes > MAX_DIFF_FILE_BYTES || state.totalLines >= MAX_DIFF_TOTAL_LINES) { file.truncated = true; return; }
  state.fileBytes = nextBytes;
  state.totalLines += 1;
  const prefix = line[0];
  const text = line.slice(1);
  if (prefix === '+') { file.additions += 1; hunk.lines.push({ kind: 'add', oldLine: null, newLine: state.newCursor++, text }); }
  else if (prefix === '-') { file.deletions += 1; hunk.lines.push({ kind: 'del', oldLine: state.oldCursor++, newLine: null, text }); }
  else hunk.lines.push({ kind: 'context', oldLine: state.oldCursor++, newLine: state.newCursor++, text: prefix === ' ' ? text : line });
}

function tryStartHunk(state: DiffParseState, file: WorkspaceDiffFile, line: string): boolean {
  const m = line.match(HUNK_HEADER_RE);
  if (!m) return false;
  state.oldCursor = Number(m[1]);
  state.newCursor = Number(m[3]);
  state.hunk = { header: line, oldStart: state.oldCursor, oldLines: m[2] ? Number(m[2]) : 1, newStart: state.newCursor, newLines: m[4] ? Number(m[4]) : 1, lines: [] };
  file.hunks.push(state.hunk);
  return true;
}

function parseUnifiedDiff(raw: string, startTotalLines: number): { files: WorkspaceDiffFile[]; totalLines: number } {
  const state: DiffParseState = { files: [], current: null, hunk: null, oldCursor: 0, newCursor: 0, fileBytes: 0, totalLines: startTotalLines };
  if (!raw) return { files: [], totalLines: startTotalLines };
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) { startNewDiffFile(state, line); continue; }
    const file = state.current;
    if (!file || (!state.hunk && applyFileMetadataLine(file, line))) continue;
    if (!tryStartHunk(state, file, line) && state.hunk) appendHunkLine(state, line);
  }
  return { files: state.files, totalLines: state.totalLines };
}

async function readUntrackedFileDiff(repoRoot: string, relPath: string, totalLines: number): Promise<{ file: WorkspaceDiffFile | null; totalLines: number }> {
  const absPath = path.resolve(repoRoot, relPath);
  if (!isPathInsideRoot(repoRoot, absPath)) return { file: null, totalLines };
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(absPath); } catch { return { file: null, totalLines }; }
  if (!stat.isFile()) return { file: null, totalLines };
  const handle = await fs.promises.open(absPath, 'r');
  try {
    const cap = Math.min(stat.size, MAX_DIFF_FILE_BYTES + 1);
    const buf = Buffer.allocUnsafe(cap);
    const { bytesRead } = cap > 0 ? await handle.read(buf, 0, cap, 0) : { bytesRead: 0 };
    const slice = buf.subarray(0, bytesRead);
    if (slice.subarray(0, Math.min(bytesRead, BINARY_PROBE_BYTES)).includes(0)) {
      return { file: { path: relPath, status: 'untracked', additions: 0, deletions: 0, binary: true, truncated: false, hunks: [] }, totalLines };
    }
    const rawLines = slice.subarray(0, Math.min(bytesRead, MAX_DIFF_FILE_BYTES)).toString('utf8').split('\n');
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const budget = Math.max(0, MAX_DIFF_TOTAL_LINES - totalLines);
    const kept = rawLines.slice(0, budget);
    const lines: WorkspaceDiffLine[] = kept.map((text, idx) => ({ kind: 'add', oldLine: null, newLine: idx + 1, text }));
    const hunks: WorkspaceDiffHunk[] = kept.length > 0 ? [{ header: `@@ -0,0 +1,${kept.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: kept.length, lines }] : [];
    return {
      file: { path: relPath, status: 'untracked', additions: kept.length, deletions: 0, binary: false, truncated: stat.size > MAX_DIFF_FILE_BYTES || rawLines.length > budget, hunks },
      totalLines: totalLines + kept.length,
    };
  } finally { await handle.close(); }
}

async function appendUntrackedFiles(repoRoot: string, files: WorkspaceDiffFile[], startLines: number, pathFilter?: readonly string[]): Promise<void> {
  const args = ['ls-files', '--others', '--exclude-standard', '-z', ...(pathFilter && pathFilter.length > 0 ? ['--', ...pathFilter] : [])];
  const raw = await tryGit(repoRoot, args);
  if (!raw) return;
  let totalLines = startLines;
  const seen = new Set(files.map((f) => f.path));
  for (const relPath of raw.split('\0')) {
    if (!relPath || seen.has(relPath) || /(^|\/)node_modules(\/|$)/.test(relPath)) continue;
    const res = await readUntrackedFileDiff(repoRoot, relPath, totalLines);
    totalLines = res.totalLines;
    if (res.file) { seen.add(res.file.path); files.push(res.file); }
  }
}

async function resolveBranchBaseRef(repoRoot: string): Promise<{ baseRef: string | null; diffArgs: string[] }> {
  if (!(await hasHeadCommit(repoRoot))) return { baseRef: null, diffArgs: [] };
  const upstream = (await tryGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']))?.trim();
  const currentBranch = (await tryGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
  for (const candidate of [...(upstream ? [upstream] : []), 'main', 'master', 'origin/main', 'origin/master']) {
    if (candidate === currentBranch || (await tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', candidate])) === null) continue;
    const mergeBase = (await tryGit(repoRoot, ['merge-base', 'HEAD', candidate]))?.trim();
    if (mergeBase) return { baseRef: candidate, diffArgs: [mergeBase, 'HEAD'] };
  }
  const hasParent = (await tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD~1'])) !== null;
  return hasParent ? { baseRef: 'HEAD~1', diffArgs: ['HEAD~1', 'HEAD'] } : { baseRef: 'HEAD', diffArgs: [] };
}

interface BbEntryLite { id?: string; rawMessageId?: string | null; touchedFiles?: unknown; }

function normalizeTouchedRelPath(repoRoot: string, raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const rel = path.isAbsolute(raw) ? path.relative(repoRoot, raw) : raw.replace(/^\.\//, '');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
}

function entryMatchesTurn(entry: BbEntryLite, turnMessageId: string | null, msgTurnId: string | undefined): boolean {
  if (!turnMessageId) return true;
  return entry.rawMessageId === turnMessageId || entry.id === turnMessageId || (Boolean(msgTurnId) && entry.rawMessageId === msgTurnId);
}

function collectTurnTouchedFiles(facade: DaemonServiceFacade, repoRoot: string, conversationId: string, turnMessageId: string | null): string[] {
  const bb = facade.workflowBlackboard?.readBlackboardFiltered({ conversationId, fields: ['entries.id', 'entries.rawMessageId', 'entries.touchedFiles'], entryLimit: 50 });
  const entries = ((bb as { entries?: BbEntryLite[] } | undefined)?.entries) ?? [];
  const msgTurnId = turnMessageId ? facade.listMessages?.({ conversationId, limit: 50, latest: true })?.find((m) => m.id === turnMessageId)?.turnId : undefined;
  const matched = turnMessageId ? entries.filter((e) => entryMatchesTurn(e, turnMessageId, msgTurnId)) : entries.slice(-1);
  const paths = new Set<string>();
  for (const entry of matched) {
    for (const raw of (Array.isArray(entry.touchedFiles) ? entry.touchedFiles : [])) {
      const rel = normalizeTouchedRelPath(repoRoot, raw);
      if (rel) paths.add(rel);
    }
  }
  return Array.from(paths);
}

async function computeTurnDiff(
  facade: DaemonServiceFacade, repoRoot: string, baseFlags: readonly string[], conversationId: string | null, turnMessageId: string | null,
): Promise<{ baseRef: string | null; files: WorkspaceDiffFile[] }> {
  if (conversationId && turnMessageId) {
    const preRef = `refs/mbot/checkpoints/${sanitizeSegment(conversationId)}/${sanitizeSegment(turnMessageId)}-pre`;
    const postRef = `refs/mbot/checkpoints/${sanitizeSegment(conversationId)}/${sanitizeSegment(turnMessageId)}-post`;
    if (await gitRefExists(repoRoot, preRef)) {
      const hasPost = await gitRefExists(repoRoot, postRef);
      const parsed = parseUnifiedDiff(await runGit(repoRoot, [...baseFlags, preRef, ...(hasPost ? [postRef] : [])]), 0);
      if (!hasPost) await appendUntrackedFiles(repoRoot, parsed.files, parsed.totalLines);
      return { baseRef: preRef, files: parsed.files };
    }
  }
  if (!conversationId) return { baseRef: null, files: [] };
  const touched = collectTurnTouchedFiles(facade, repoRoot, conversationId, turnMessageId);
  if (touched.length === 0) return { baseRef: null, files: [] };
  const headExists = await hasHeadCommit(repoRoot);
  const parsed = parseUnifiedDiff(await runGit(repoRoot, [...baseFlags, headExists ? 'HEAD' : '--cached', '--', ...touched]), 0);
  await appendUntrackedFiles(repoRoot, parsed.files, parsed.totalLines, touched);
  return { baseRef: headExists ? 'HEAD' : null, files: parsed.files };
}

async function computeRepoDiff(
  facade: DaemonServiceFacade, repoRoot: string, scope: DiffScope,
  params: { conversationId: string | null; turnMessageId: string | null; ignoreWhitespace: boolean },
): Promise<{ baseRef: string | null; files: WorkspaceDiffFile[] }> {
  const baseFlags = ['diff', '--no-color', '--unified=3', '-M', ...(params.ignoreWhitespace ? ['-w'] : [])];
  if (scope === 'uncommitted') {
    const headExists = await hasHeadCommit(repoRoot);
    const parsed = parseUnifiedDiff(await runGit(repoRoot, [...baseFlags, headExists ? 'HEAD' : '--cached']), 0);
    await appendUntrackedFiles(repoRoot, parsed.files, parsed.totalLines);
    return { baseRef: headExists ? 'HEAD' : null, files: parsed.files };
  }
  if (scope === 'branch') {
    const { baseRef, diffArgs } = await resolveBranchBaseRef(repoRoot);
    return diffArgs.length === 0 ? { baseRef, files: [] } : { baseRef, files: parseUnifiedDiff(await runGit(repoRoot, [...baseFlags, ...diffArgs]), 0).files };
  }
  return computeTurnDiff(facade, repoRoot, baseFlags, params.conversationId, params.turnMessageId);
}

async function handleGetWorkspaceDiffRoute(facade: DaemonServiceFacade, sendJson: HttpRouteHelpers['sendJson'], res: ServerResponse, url: URL): Promise<void> {
  const scope = parseDiffScope(url.searchParams.get('scope'));
  const conversationId = url.searchParams.get('conversationId')?.trim() || null;
  const turnMessageId = url.searchParams.get('turnMessageId')?.trim() || null;
  const ignoreWhitespace = url.searchParams.get('ignoreWhitespace') === '1';
  const { validRoots } = await resolveWorkspaceRoots(facade, url.searchParams.get('cwd'), conversationId);
  const repos = await discoverGitRepos(validRoots);
  const targetRepo = await selectTargetRepo(repos, url.searchParams.get('repoRoot'), validRoots);
  if (!targetRepo) {
    sendJson(res, 200, { ok: true, data: { isGitRepo: false, repoRoot: null, branch: null, baseRef: null, repos, scope, stats: { filesChanged: 0, additions: 0, deletions: 0 }, files: [] } satisfies WorkspaceDiffResponseData });
    return;
  }
  const { baseRef, files } = await computeRepoDiff(facade, targetRepo.path, scope, { conversationId, turnMessageId, ignoreWhitespace });
  const stats = files.reduce((acc, f) => ({ filesChanged: acc.filesChanged + 1, additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }), { filesChanged: 0, additions: 0, deletions: 0 });
  sendJson(res, 200, { ok: true, data: { isGitRepo: true, repoRoot: targetRepo.path, branch: targetRepo.branch ?? null, baseRef, repos, scope, stats, files } satisfies WorkspaceDiffResponseData });
}

export function buildWorkspaceDiffRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  return [helpers.route('GET', '/api/files/diff', ({ res, url }) => handleGetWorkspaceDiffRoute(facade, helpers.sendJson, res, url))];
}
