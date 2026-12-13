/**
 * Purpose: Bounded local repository icon auto-discovery into mbot-media:// content-addressed storage with 24h TTL caching.
 * Context: Provides automatic fallback icons for projects when manual project.icon is null/unset without executing JS/SVG scripts (T151 / A-103).
 * Exports/Usage: Export AUTO_ICON_CANDIDATES, AUTO_ICON_TTL_MS, MAX_AUTO_ICON_BYTES, ProjectAutoIconCache, and resolveProjectAutoIcon.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:path, ../contracts-media.ts, ../http/workspace-files-roots.ts, and ../media/media-blob-store.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { UploadMediaImageInput, UploadMediaImageResult } from '../contracts-media.ts';
import { isPathInsideRoot } from '../http/workspace-files-roots.ts';
import { sniffMediaImageType } from '../media/media-blob-store.ts';

export const AUTO_ICON_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_AUTO_ICON_BYTES = 2 * 1024 * 1024;
export const AUTO_ICON_CANDIDATES = [
  'icon.png',
  'public/favicon.png',
  'public/icon.png',
  'packages/desktop/src-tauri/icons/128x128.png',
  'apps/desktop/resources/icon.png',
  'assets/icon.png',
] as const;

export interface AutoIconMediaUploader {
  uploadMediaImage(input: UploadMediaImageInput): Promise<UploadMediaImageResult>;
}

export interface AutoIconCacheEntry {
  readonly autoIcon: string | null;
  readonly candidateRealPath: string | null;
  readonly mtimeMs: number | null;
  readonly cachedAtMs: number;
}

export interface ResolveProjectAutoIconOptions {
  readonly rootPath: string;
  readonly manualIcon?: string | null;
  readonly media?: AutoIconMediaUploader | null;
  readonly cache?: ProjectAutoIconCache;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface DiscoveredCandidate {
  readonly realPath: string;
  readonly relPath: string;
  readonly mtimeMs: number;
  readonly bytes: Buffer;
}

export class ProjectAutoIconCache {
  readonly #entries = new Map<string, AutoIconCacheEntry>();

  get(canonicalRoot: string): AutoIconCacheEntry | undefined {
    return this.#entries.get(canonicalRoot);
  }

  set(canonicalRoot: string, entry: AutoIconCacheEntry): void {
    this.#entries.set(canonicalRoot, entry);
  }

  delete(canonicalRoot: string): void {
    this.#entries.delete(canonicalRoot);
  }

  clear(): void {
    this.#entries.clear();
  }
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return null;
  }
}

async function safeStat(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(targetPath);
  } catch {
    return null;
  }
}

async function safeLstat(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(targetPath);
  } catch {
    return null;
  }
}

async function readValidCandidate(canonicalRoot: string, relPath: string): Promise<DiscoveredCandidate | null> {
  const joined = path.join(canonicalRoot, relPath);
  if (!(await safeLstat(joined))) return null;
  const realPath = await safeRealpath(joined);
  if (!realPath || !isPathInsideRoot(canonicalRoot, realPath)) return null;
  const stat = await safeStat(realPath);
  if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_AUTO_ICON_BYTES) return null;
  try {
    const bytes = await fs.promises.readFile(realPath);
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_AUTO_ICON_BYTES) return null;
    if (!sniffMediaImageType(bytes)) return null;
    return { realPath, relPath, mtimeMs: stat.mtimeMs, bytes };
  } catch {
    return null;
  }
}

async function isCacheEntryFresh(
  entry: AutoIconCacheEntry,
  nowMs: number,
  ttlMs: number,
): Promise<boolean> {
  if (nowMs - entry.cachedAtMs >= ttlMs) return false;
  if (entry.candidateRealPath === null) return true;
  const stat = await safeStat(entry.candidateRealPath);
  return Boolean(stat && stat.isFile() && stat.mtimeMs === entry.mtimeMs);
}

async function findFirstValidIcon(canonicalRoot: string): Promise<DiscoveredCandidate | null> {
  for (const relPath of AUTO_ICON_CANDIDATES) {
    const candidate = await readValidCandidate(canonicalRoot, relPath);
    if (candidate) return candidate;
  }
  return null;
}

export async function resolveProjectAutoIcon(options: ResolveProjectAutoIconOptions): Promise<string | null> {
  if (options.manualIcon && options.manualIcon.trim().length > 0) return null;
  if (!options.media || typeof options.media.uploadMediaImage !== 'function') return null;
  const canonicalRoot = await safeRealpath(options.rootPath);
  if (!canonicalRoot) return null;

  const nowMs = (options.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? AUTO_ICON_TTL_MS;
  const cached = options.cache?.get(canonicalRoot);
  if (cached && (await isCacheEntryFresh(cached, nowMs, ttlMs))) {
    return cached.autoIcon;
  }

  const candidate = await findFirstValidIcon(canonicalRoot);
  if (!candidate) {
    options.cache?.set(canonicalRoot, { autoIcon: null, candidateRealPath: null, mtimeMs: null, cachedAtMs: nowMs });
    return null;
  }

  try {
    const uploaded = await options.media.uploadMediaImage({
      dataBase64: candidate.bytes.toString('base64'),
      label: `${path.basename(canonicalRoot)}:${candidate.relPath}`,
    });
    const autoIcon = uploaded.image.url;
    options.cache?.set(canonicalRoot, {
      autoIcon,
      candidateRealPath: candidate.realPath,
      mtimeMs: candidate.mtimeMs,
      cachedAtMs: nowMs,
    });
    return autoIcon;
  } catch {
    return null;
  }
}
