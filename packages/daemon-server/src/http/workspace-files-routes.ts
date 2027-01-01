/**
 * Purpose: Read-only HTTP REST route builders for workspace file inspection, raw streaming, and bounded search.
 * Context: Exposes GET /api/files/read, GET /api/files/raw, and GET /api/files/search for web-ui workspace preview.
 * Exports/Usage: Export buildWorkspaceFileRoutes and WorkspaceFile* types from './workspace-files-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./settings-partner-routes.ts, and ./workspace-files-index.ts.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import type { DaemonServiceFacade } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { buildWorkspaceDirectoryRoutes } from './workspace-dir-routes.ts';
import { buildWorkspaceDiffRoutes } from './workspace-diff-routes.ts';
import { buildWorkspaceOpenWithRoutes } from './workspace-files-open-routes.ts';
import {
  resolveLazyWorkspaceFileAcrossRoots,
  toRelativePath,
  walkWorkspaceFilesAcrossRoots,
  type WorkspaceFileSearchItem,
} from './workspace-files-index.ts';
import {
  expandHomePath,
  findOwningRoot,
  httpErr,
  resolveWorkspaceRoots,
} from './workspace-files-roots.ts';

export type { WorkspaceFileSearchItem };

export type WorkspaceFileKind = 'markdown' | 'code' | 'json' | 'csv' | 'html' | 'image' | 'pdf' | 'binary';

export interface WorkspaceFileAmbiguousData {
  readonly ambiguous: true;
  readonly requestedPath: string;
  readonly candidates: readonly WorkspaceFileSearchItem[];
}

export interface WorkspaceFileReadData {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  kind: WorkspaceFileKind;
  language: string;
  mimeType: string;
  truncated: boolean;
  content?: string;
  readonly ambiguous?: false;
  readonly resolvedFrom?: string;
  readonly matchedBy?: 'exact' | 'suffix' | 'basename';
}

export type WorkspaceFileReadResponseData = WorkspaceFileReadData | WorkspaceFileAmbiguousData;

const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_RAW_BYTES = 25 * 1024 * 1024;
const DEFAULT_SEARCH_LIMIT = 30;

const KIND_BY_EXT: Record<string, WorkspaceFileKind> = {
  '.md': 'markdown', '.mdx': 'markdown', '.markdown': 'markdown',
  '.json': 'json', '.jsonc': 'json',
  '.csv': 'csv', '.tsv': 'csv',
  '.html': 'html', '.htm': 'html',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image',
  '.webp': 'image', '.svg': 'image', '.bmp': 'image', '.ico': 'image', '.avif': 'image',
  '.pdf': 'pdf',
};

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx',
  '.md': 'markdown', '.mdx': 'markdown', '.markdown': 'markdown',
  '.json': 'json', '.jsonc': 'json',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.html': 'html', '.htm': 'html', '.xml': 'xml', '.svg': 'xml',
  '.csv': 'csv', '.tsv': 'csv',
  '.py': 'python', '.rs': 'rust', '.go': 'go', '.java': 'java',
  '.rb': 'ruby', '.php': 'php', '.swift': 'swift', '.kt': 'kotlin',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.sql': 'sql',
  '.txt': 'plaintext', '.log': 'plaintext',
};

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
  '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jsonc': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.mdx': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
};

const DEFAULT_MIME_BY_KIND: Record<WorkspaceFileKind, string> = {
  markdown: 'text/markdown; charset=utf-8',
  code: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  image: 'application/octet-stream',
  pdf: 'application/pdf',
  binary: 'application/octet-stream',
};

const NON_TEXT_KINDS = new Set<WorkspaceFileKind>(['image', 'pdf', 'binary']);

function validateRequestedFilePath(rawPath: string | null): string {
  if (!rawPath || rawPath.trim() === '' || rawPath.includes('\0')) {
    throw httpErr(400, 'INVALID_PATH', 'Query parameter "path" is required and must not contain null bytes.');
  }
  return rawPath;
}

interface ExactFileMatch {
  readonly resolvedPath: string;
  readonly matchedRoot: string;
  readonly stat: fs.Stats;
}

async function resolveExactFileAcrossRoots(
  expandedPath: string,
  baseCwd: string,
  validRoots: readonly string[],
): Promise<{ exact: ExactFileMatch | null; notFoundTarget: string }> {
  if (path.isAbsolute(expandedPath)) {
    const resolvedPath = path.resolve(expandedPath);
    const stat = await tryStatRegularFile(resolvedPath);
    if (!stat) return { exact: null, notFoundTarget: resolvedPath };
    return {
      exact: { resolvedPath, matchedRoot: findOwningRoot(resolvedPath, validRoots, baseCwd), stat },
      notFoundTarget: resolvedPath,
    };
  }
  const searchRoots = validRoots.length > 0 ? validRoots : [baseCwd];
  for (const root of searchRoots) {
    const candidate = path.resolve(root, expandedPath);
    const stat = await tryStatRegularFile(candidate);
    if (stat) return { exact: { resolvedPath: candidate, matchedRoot: root, stat }, notFoundTarget: candidate };
  }
  return { exact: null, notFoundTarget: path.resolve(baseCwd, expandedPath) };
}

async function assertExplicitCwdNotFile(baseCwd: string): Promise<void> {
  try {
    const stat = await fs.promises.stat(baseCwd);
    if (!stat.isDirectory()) throw httpErr(400, 'NOT_A_DIRECTORY', `Path is not a directory: ${baseCwd}`);
  } catch (err) {
    if (!isNotFoundFsError(err)) throw err;
  }
}

function isNotFoundFsError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function tryStatRegularFile(targetPath: string): Promise<fs.Stats | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(targetPath);
  } catch (err) {
    if (isNotFoundFsError(err)) return null;
    throw err;
  }
  if (stat.isDirectory()) throw httpErr(400, 'IS_DIRECTORY', `Path is a directory: ${targetPath}`);
  if (!stat.isFile()) throw httpErr(400, 'NOT_A_FILE', `Path is not a regular file: ${targetPath}`);
  return stat;
}

async function statRegularFile(targetPath: string): Promise<fs.Stats> {
  const stat = await tryStatRegularFile(targetPath);
  if (!stat) throw httpErr(404, 'NOT_FOUND', `File not found: ${targetPath}`);
  return stat;
}

async function statDirectory(targetPath: string): Promise<fs.Stats> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(targetPath);
  } catch (err) {
    if (isNotFoundFsError(err)) throw httpErr(404, 'NOT_FOUND', `Directory not found: ${targetPath}`);
    throw err;
  }
  if (!stat.isDirectory()) throw httpErr(400, 'NOT_A_DIRECTORY', `Path is not a directory: ${targetPath}`);
  return stat;
}

function detectLanguage(filePath: string, ext: string): string {
  if (LANGUAGE_BY_EXT[ext]) return LANGUAGE_BY_EXT[ext];
  if (path.basename(filePath).toLowerCase() === 'dockerfile') return 'dockerfile';
  return 'plaintext';
}

function resolveMimeType(ext: string, kind: WorkspaceFileKind): string {
  if (kind === 'binary') return 'application/octet-stream';
  return MIME_BY_EXT[ext] ?? DEFAULT_MIME_BY_KIND[kind];
}

function hasNullByte(buf: Buffer): boolean {
  const probeLen = Math.min(buf.byteLength, BINARY_PROBE_BYTES);
  return buf.subarray(0, probeLen).includes(0);
}

async function readBoundedPrefix(filePath: string, sizeBytes: number): Promise<Buffer> {
  const toRead = Math.min(sizeBytes, MAX_TEXT_READ_BYTES);
  if (toRead <= 0) return Buffer.alloc(0);
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function buildReadResponse(
  resolvedPath: string,
  baseCwd: string,
  stat: fs.Stats,
): Promise<WorkspaceFileReadData> {
  const ext = path.extname(resolvedPath).toLowerCase();
  const baseKind: WorkspaceFileKind = KIND_BY_EXT[ext] ?? 'code';
  let kind = baseKind;
  let content: string | undefined;
  let truncated = false;

  if (!NON_TEXT_KINDS.has(baseKind)) {
    const prefix = await readBoundedPrefix(resolvedPath, stat.size);
    if (hasNullByte(prefix)) {
      kind = 'binary';
    } else {
      content = prefix.toString('utf8');
      truncated = stat.size > MAX_TEXT_READ_BYTES;
    }
  }

  return {
    path: resolvedPath,
    relativePath: toRelativePath(baseCwd, resolvedPath),
    name: path.basename(resolvedPath),
    ext,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    kind,
    language: detectLanguage(resolvedPath, ext),
    mimeType: resolveMimeType(ext, kind),
    truncated,
    ...(content !== undefined ? { content } : {}),
  };
}

function clampSearchLimit(raw: string | null): number {
  if (!raw || raw.trim() === '') return DEFAULT_SEARCH_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_SEARCH_LIMIT;
  return Math.max(1, Math.min(100, Math.floor(parsed)));
}

function subsequenceScore(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let pos = 0;
  let contiguous = 0;
  let prevIdx = -2;
  for (let i = 0; i < haystack.length && pos < needle.length; i += 1) {
    if (haystack[i] === needle[pos]) {
      if (i === prevIdx + 1) contiguous += 1;
      prevIdx = i;
      pos += 1;
    }
  }
  return pos === needle.length ? 100 + contiguous * 5 : 0;
}

function scoreSearchCandidate(item: WorkspaceFileSearchItem, query: string, terms: readonly string[]): number {
  const nameLower = item.name.toLowerCase();
  const relLower = item.relativePath.toLowerCase();
  if (nameLower === query) return 1000;
  if (nameLower.startsWith(query)) return 800;
  if (nameLower.includes(query)) return 600;
  if (relLower.includes(query)) return 400;
  if (terms.length > 1 && terms.every((t) => relLower.includes(t))) {
    const nameHits = terms.filter((t) => nameLower.includes(t)).length;
    return 300 + nameHits * 50;
  }
  const compactQuery = terms.join('');
  return Math.max(subsequenceScore(nameLower, compactQuery), subsequenceScore(relLower, compactQuery));
}

function filterAndRankFiles(
  files: readonly WorkspaceFileSearchItem[],
  rawQuery: string | null,
  limit: number,
): WorkspaceFileSearchItem[] {
  const query = (rawQuery ?? '').trim().toLowerCase();
  if (!query) {
    return [...files].sort((a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath)).slice(0, limit);
  }
  const terms = query.split(/\s+/).filter(Boolean);
  const scored: { item: WorkspaceFileSearchItem; score: number }[] = [];
  for (const item of files) {
    const score = scoreSearchCandidate(item, query, terms);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || b.item.mtimeMs - a.item.mtimeMs || a.item.relativePath.localeCompare(b.item.relativePath));
  return scored.slice(0, limit).map((entry) => entry.item);
}

async function handleReadFileRoute(
  facade: DaemonServiceFacade,
  sendJson: HttpRouteHelpers['sendJson'],
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const rawPath = validateRequestedFilePath(url.searchParams.get('path'));
  const { baseCwd, validRoots } = await resolveWorkspaceRoots(
    facade,
    url.searchParams.get('cwd'),
    url.searchParams.get('conversationId'),
  );
  const { exact, notFoundTarget } = await resolveExactFileAcrossRoots(expandHomePath(rawPath), baseCwd, validRoots);
  if (exact) {
    const data = await buildReadResponse(exact.resolvedPath, exact.matchedRoot, exact.stat);
    sendJson(res, 200, { ok: true, data });
    return;
  }
  const resolution = await resolveLazyWorkspaceFileAcrossRoots(validRoots, rawPath);
  if (resolution.kind === 'none') {
    throw httpErr(404, 'NOT_FOUND', `File not found: ${notFoundTarget}`);
  }
  if (resolution.kind === 'ambiguous') {
    const data: WorkspaceFileAmbiguousData = {
      ambiguous: true,
      requestedPath: rawPath,
      candidates: resolution.candidates,
    };
    sendJson(res, 200, { ok: true, data });
    return;
  }
  const stat = await statRegularFile(resolution.match.path);
  const matchedRoot = resolution.matchedRoot ?? findOwningRoot(resolution.match.path, validRoots, baseCwd);
  const data = await buildReadResponse(resolution.match.path, matchedRoot, stat);
  const enriched: WorkspaceFileReadData = {
    ...data,
    resolvedFrom: rawPath,
    matchedBy: resolution.matchedBy,
  };
  sendJson(res, 200, { ok: true, data: enriched });
}

export interface ResolvedWorkspaceRegularFile {
  readonly targetPath: string;
  readonly matchedRoot: string;
  readonly stat: fs.Stats;
}

export async function resolveWorkspaceRegularFile(
  facade: DaemonServiceFacade, rawPathInput: string | null, cwd: string | null, conversationId: string | null,
): Promise<ResolvedWorkspaceRegularFile> {
  const rawPath = validateRequestedFilePath(rawPathInput);
  const { baseCwd, validRoots } = await resolveWorkspaceRoots(facade, cwd, conversationId);
  const { exact, notFoundTarget } = await resolveExactFileAcrossRoots(expandHomePath(rawPath), baseCwd, validRoots);
  if (exact) return { targetPath: exact.resolvedPath, matchedRoot: exact.matchedRoot, stat: exact.stat };
  const resolution = await resolveLazyWorkspaceFileAcrossRoots(validRoots, rawPath);
  if (resolution.kind !== 'unique') throw httpErr(404, 'NOT_FOUND', `File not found: ${notFoundTarget}`);
  const targetPath = resolution.match.path;
  const stat = await statRegularFile(targetPath);
  const matchedRoot = resolution.matchedRoot ?? findOwningRoot(targetPath, validRoots, baseCwd);
  return { targetPath, matchedRoot, stat };
}

function buildAttachmentDisposition(filePath: string): string {
  const basename = path.basename(filePath);
  const asciiFallback = basename.replace(/[^\x20-\x7E]|["\\;/]/g, '_') || 'download';
  const encodedName = encodeURIComponent(basename).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`;
}

async function handleRawFileRoute(facade: DaemonServiceFacade, res: ServerResponse, url: URL): Promise<void> {
  const { targetPath, stat } = await resolveWorkspaceRegularFile(
    facade, url.searchParams.get('path'), url.searchParams.get('cwd'), url.searchParams.get('conversationId'),
  );
  if (stat.size > MAX_RAW_BYTES) throw httpErr(413, 'FILE_TOO_LARGE', `Raw file exceeds 25 MiB limit (${stat.size} bytes).`);
  const ext = path.extname(targetPath).toLowerCase();
  const candidateKind: WorkspaceFileKind = KIND_BY_EXT[ext] ?? 'code';
  const buf = await fs.promises.readFile(targetPath);
  const finalKind = !NON_TEXT_KINDS.has(candidateKind) && !MIME_BY_EXT[ext] && hasNullByte(buf) ? 'binary' : candidateKind;
  const downloadFlag = url.searchParams.get('download');
  res.statusCode = 200;
  res.setHeader('Content-Type', resolveMimeType(ext, finalKind));
  res.setHeader('Content-Length', String(buf.byteLength));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (downloadFlag === '1' || downloadFlag === 'true') res.setHeader('Content-Disposition', buildAttachmentDisposition(targetPath));
  res.end(buf);
}

async function handleSearchFilesRoute(
  facade: DaemonServiceFacade,
  sendJson: HttpRouteHelpers['sendJson'],
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const { baseCwd, validRoots, hasExplicitCwd } = await resolveWorkspaceRoots(
    facade,
    url.searchParams.get('cwd'),
    url.searchParams.get('conversationId'),
  );
  if (validRoots.length === 0) {
    await statDirectory(baseCwd);
  } else if (hasExplicitCwd && !validRoots.includes(baseCwd)) {
    await assertExplicitCwdNotFile(baseCwd);
  }
  const limit = clampSearchLimit(url.searchParams.get('limit'));
  const scanned = await walkWorkspaceFilesAcrossRoots(validRoots);
  const files = filterAndRankFiles(scanned, url.searchParams.get('q'), limit);
  sendJson(res, 200, { ok: true, data: { cwd: baseCwd, files } });
}

export function buildWorkspaceFileRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/files/read', ({ res, url }) => handleReadFileRoute(facade, sendJson, res, url)),
    route('GET', '/api/files/raw', ({ res, url }) => handleRawFileRoute(facade, res, url)),
    route('GET', '/api/files/search', ({ res, url }) => handleSearchFilesRoute(facade, sendJson, res, url)),
    ...buildWorkspaceDirectoryRoutes(facade, helpers),
    ...buildWorkspaceDiffRoutes(facade, helpers),
    ...buildWorkspaceOpenWithRoutes(facade, helpers),
  ];
}
