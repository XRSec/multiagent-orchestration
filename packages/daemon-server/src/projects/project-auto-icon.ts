/**
 * Purpose: Persistent dual-TTL auto-icon cache, in-flight deduplication, and max-3 concurrency coordinator.
 * Context: Bridges 4-stage discovery (project-icon-discovery.ts) into mbot-media:// blobs and ProjectAutoIconMeta DTOs (T162 / A-113).
 * Exports/Usage: Export ProjectAutoIconCache, resolveProjectAutoIconMeta, resolveProjectAutoIcon, resolveProjectAutoIconForSummary, and TTL constants.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts-media.ts, ./project-icon-discovery.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UploadMediaImageInput, UploadMediaImageResult } from '../contracts-media.ts';
import type { RemoteMediaFetcherDeps } from '../media/remote-media-fetcher.ts';
import {
  AUTO_ICON_CANDIDATES,
  MAX_AUTO_ICON_BYTES,
  discoverProjectIconOutcome,
  type ProjectAutoIconKind,
} from './project-icon-discovery.ts';

export { AUTO_ICON_CANDIDATES, MAX_AUTO_ICON_BYTES, type ProjectAutoIconKind };

export const AUTO_ICON_TTL_MS = 24 * 60 * 60 * 1000;
export const AUTO_ICON_NEGATIVE_TTL_MS = 60 * 60 * 1000;
export const MAX_CONCURRENT_AUTO_ICON_DISCOVERIES = 3;
const CACHE_FILENAME = 'project-auto-icons.json';

export interface ProjectAutoIconMeta {
  readonly icon: string | null;
  readonly candidateIcon: string | null;
  readonly source: string;
  readonly kind: ProjectAutoIconKind;
  readonly candidate: boolean;
  readonly checkedAt: number;
}
export interface AutoIconMediaUploader {
  uploadMediaImage(input: UploadMediaImageInput): Promise<UploadMediaImageResult>;
}
export interface AutoIconCacheEntry {
  readonly icon: string | null;
  readonly candidateIcon: string | null;
  readonly source: string;
  readonly kind: ProjectAutoIconKind;
  readonly candidate: boolean;
  readonly candidateRealPath: string | null;
  readonly mtimeMs: number | null;
  readonly checkedAt: number;
}
export interface ProjectAutoIconCacheOptions { readonly stateDir?: string; }
export interface ResolveProjectAutoIconOptions extends RemoteMediaFetcherDeps {
  readonly rootPath: string;
  readonly manualIcon?: string | null;
  readonly media?: AutoIconMediaUploader | null;
  readonly cache?: ProjectAutoIconCache;
  readonly ttlMs?: number;
  readonly negativeTtlMs?: number;
  readonly allowNetwork?: boolean;
  readonly refresh?: boolean;
  readonly skipCacheWrite?: boolean;
  readonly budgetMs?: number;
  readonly now?: () => number;
}

class DiscoverySemaphore {
  #active = 0;
  readonly #waiters: Array<() => void> = [];
  readonly #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#limit) await new Promise<void>((resolve) => this.#waiters.push(resolve));
    this.#active += 1;
    try { return await fn(); } finally {
      this.#active -= 1;
      const next = this.#waiters.shift();
      if (next) next();
    }
  }
}

const SHARED_SEMAPHORE = new DiscoverySemaphore(MAX_CONCURRENT_AUTO_ICON_DISCOVERIES);
const isValidKind = (v: unknown): v is ProjectAutoIconKind => v === 'local' || v === 'website' || v === 'github' || v === 'none';

function parseCacheEntry(raw: unknown): AutoIconCacheEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isValidKind(r.kind) || typeof r.checkedAt !== 'number' || !Number.isFinite(r.checkedAt)) return null;
  return {
    icon: typeof r.icon === 'string' ? r.icon : null,
    candidateIcon: typeof r.candidateIcon === 'string' ? r.candidateIcon : null,
    source: typeof r.source === 'string' ? r.source : '',
    kind: r.kind,
    candidate: Boolean(r.candidate),
    candidateRealPath: typeof r.candidateRealPath === 'string' ? r.candidateRealPath : null,
    mtimeMs: typeof r.mtimeMs === 'number' && Number.isFinite(r.mtimeMs) ? r.mtimeMs : null,
    checkedAt: r.checkedAt,
  };
}

export function toAutoIconMeta(entry: AutoIconCacheEntry): ProjectAutoIconMeta {
  return {
    icon: entry.icon, candidateIcon: entry.candidateIcon, source: entry.source,
    kind: entry.kind, candidate: entry.candidate, checkedAt: entry.checkedAt,
  };
}

const emptyMeta = (checkedAt: number): ProjectAutoIconMeta => ({
  icon: null, candidateIcon: null, source: '', kind: 'none', candidate: false, checkedAt,
});

export class ProjectAutoIconCache {
  readonly #entries = new Map<string, AutoIconCacheEntry>();
  readonly #pending = new Map<string, Promise<ProjectAutoIconMeta>>();
  readonly #filePath: string | null;
  #loaded = false;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(options?: ProjectAutoIconCacheOptions) {
    const cleanDir = options?.stateDir?.trim();
    this.#filePath = cleanDir ? path.join(cleanDir, CACHE_FILENAME) : null;
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#filePath || !fs.existsSync(this.#filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        const entry = parseCacheEntry(val);
        if (entry) this.#entries.set(key, entry);
      }
    } catch { /* Ignore corrupt cache JSON and rebuild cleanly. */ }
  }

  async #flushToDisk(): Promise<void> {
    if (!this.#filePath) return;
    const filePath = this.#filePath;
    const payload = JSON.stringify(Object.fromEntries(this.#entries.entries()), null, 2);
    this.#writeChain = this.#writeChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
        await fs.promises.writeFile(tmpPath, payload, 'utf8');
        await fs.promises.rename(tmpPath, filePath);
      })
      .catch(() => undefined);
    await this.#writeChain;
  }

  get(canonicalRoot: string): AutoIconCacheEntry | undefined { this.#ensureLoaded(); return this.#entries.get(canonicalRoot); }
  set(canonicalRoot: string, entry: AutoIconCacheEntry): void { this.#ensureLoaded(); this.#entries.set(canonicalRoot, entry); void this.#flushToDisk(); }
  async setAndPersist(canonicalRoot: string, entry: AutoIconCacheEntry): Promise<void> {
    this.#ensureLoaded();
    this.#entries.set(canonicalRoot, entry);
    await this.#flushToDisk();
  }
  delete(canonicalRoot: string): void { this.#ensureLoaded(); this.#entries.delete(canonicalRoot); void this.#flushToDisk(); }
  clear(): void { this.#loaded = true; this.#entries.clear(); void this.#flushToDisk(); }
  getPending(canonicalRoot: string): Promise<ProjectAutoIconMeta> | undefined { return this.#pending.get(canonicalRoot); }
  setPending(canonicalRoot: string, promise: Promise<ProjectAutoIconMeta>): void { this.#pending.set(canonicalRoot, promise); }
  deletePending(canonicalRoot: string): void { this.#pending.delete(canonicalRoot); }
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  try { return await fs.promises.realpath(targetPath); } catch { return null; }
}
async function safeStat(targetPath: string): Promise<fs.Stats | null> {
  try { return await fs.promises.stat(targetPath); } catch { return null; }
}

async function isCacheEntryFresh(
  entry: AutoIconCacheEntry, nowMs: number, positiveTtlMs: number, negativeTtlMs: number,
): Promise<boolean> {
  const ttl = entry.icon !== null || entry.candidateIcon !== null ? positiveTtlMs : negativeTtlMs;
  if (nowMs - entry.checkedAt >= ttl) return false;
  if (entry.kind === 'local' && entry.candidateRealPath !== null) {
    const stat = await safeStat(entry.candidateRealPath);
    return Boolean(stat && stat.isFile() && stat.mtimeMs === entry.mtimeMs);
  }
  return true;
}

async function persistCacheEntry(
  cache: ProjectAutoIconCache | undefined, canonicalRoot: string, entry: AutoIconCacheEntry, skipCacheWrite: boolean,
): Promise<ProjectAutoIconMeta> {
  if (!skipCacheWrite && cache) await cache.setAndPersist(canonicalRoot, entry);
  return toAutoIconMeta(entry);
}

async function runDiscoveryAndUpload(
  canonicalRoot: string, options: ResolveProjectAutoIconOptions, cached: AutoIconCacheEntry | undefined, nowMs: number,
): Promise<ProjectAutoIconMeta> {
  const skipWrite = Boolean(options.skipCacheWrite);
  const media = options.media!;
  const hasPreviousPositive = Boolean(cached && (cached.icon !== null || cached.candidateIcon !== null));
  try {
    const outcome = await SHARED_SEMAPHORE.run(() => discoverProjectIconOutcome({
      rootPath: canonicalRoot, allowNetwork: options.allowNetwork, budgetMs: options.budgetMs,
      fetchFn: options.fetchFn, lookupFn: options.lookupFn,
    }));
    if (!outcome.result) {
      if (hasPreviousPositive && outcome.hadTransientError && cached) {
        return persistCacheEntry(options.cache, canonicalRoot, { ...cached, checkedAt: nowMs }, skipWrite);
      }
      return persistCacheEntry(
        options.cache, canonicalRoot,
        { icon: null, candidateIcon: null, source: '', kind: 'none', candidate: false, candidateRealPath: null, mtimeMs: null, checkedAt: nowMs },
        skipWrite,
      );
    }
    const discovered = outcome.result;
    const uploaded = await media.uploadMediaImage({
      dataBase64: discovered.bytes.toString('base64'),
      label: `${path.basename(canonicalRoot)}:${discovered.source}`.slice(0, 120),
    });
    return persistCacheEntry(options.cache, canonicalRoot, {
      icon: discovered.candidate ? null : uploaded.image.url,
      candidateIcon: discovered.candidate ? uploaded.image.url : null,
      source: discovered.source, kind: discovered.kind, candidate: discovered.candidate,
      candidateRealPath: discovered.localRealPath, mtimeMs: discovered.mtimeMs, checkedAt: nowMs,
    }, skipWrite);
  } catch {
    if (hasPreviousPositive && cached) {
      return persistCacheEntry(options.cache, canonicalRoot, { ...cached, checkedAt: nowMs }, skipWrite);
    }
    return emptyMeta(nowMs);
  }
}

export async function resolveProjectAutoIconMeta(options: ResolveProjectAutoIconOptions): Promise<ProjectAutoIconMeta> {
  const nowMs = (options.now ?? Date.now)();
  if (!options.media || typeof options.media.uploadMediaImage !== 'function') return emptyMeta(nowMs);
  const canonicalRoot = await safeRealpath(options.rootPath);
  if (!canonicalRoot) return emptyMeta(nowMs);

  const cached = options.cache?.get(canonicalRoot);
  if (!options.refresh && cached && (await isCacheEntryFresh(cached, nowMs, options.ttlMs ?? AUTO_ICON_TTL_MS, options.negativeTtlMs ?? AUTO_ICON_NEGATIVE_TTL_MS))) {
    return toAutoIconMeta(cached);
  }
  const inflight = !options.refresh ? options.cache?.getPending(canonicalRoot) : undefined;
  if (inflight) return inflight;

  const task = runDiscoveryAndUpload(canonicalRoot, options, cached, nowMs).finally(() => {
    options.cache?.deletePending(canonicalRoot);
  });
  options.cache?.setPending(canonicalRoot, task);
  return task;
}

export async function resolveProjectAutoIcon(options: ResolveProjectAutoIconOptions): Promise<string | null> {
  if (options.manualIcon && options.manualIcon.trim().length > 0) return null;
  return (await resolveProjectAutoIconMeta(options)).icon;
}

export async function resolveProjectAutoIconForSummary(
  options: ResolveProjectAutoIconOptions,
): Promise<{ readonly autoIcon: string | null; readonly autoIconMeta: ProjectAutoIconMeta | null }> {
  const canonicalRoot = await safeRealpath(options.rootPath);
  const cached = canonicalRoot ? options.cache?.get(canonicalRoot) : undefined;
  if (options.manualIcon && options.manualIcon.trim().length > 0) {
    return { autoIcon: null, autoIconMeta: cached ? toAutoIconMeta(cached) : null };
  }
  if (!canonicalRoot || !options.media || typeof options.media.uploadMediaImage !== 'function') {
    return { autoIcon: null, autoIconMeta: null };
  }
  const nowMs = (options.now ?? Date.now)();
  if (cached && (await isCacheEntryFresh(cached, nowMs, options.ttlMs ?? AUTO_ICON_TTL_MS, options.negativeTtlMs ?? AUTO_ICON_NEGATIVE_TTL_MS))) {
    return { autoIcon: cached.icon, autoIconMeta: toAutoIconMeta(cached) };
  }
  const staleMeta = cached && cached.kind !== 'local' ? toAutoIconMeta(cached) : null;
  if (options.cache?.getPending(canonicalRoot)) {
    return { autoIcon: staleMeta?.icon ?? null, autoIconMeta: staleMeta };
  }
  const localOutcome = await discoverProjectIconOutcome({ rootPath: canonicalRoot, allowNetwork: false });
  if (localOutcome.result) {
    const meta = await resolveProjectAutoIconMeta({ ...options, rootPath: canonicalRoot, allowNetwork: false, refresh: true });
    return { autoIcon: meta.icon, autoIconMeta: meta };
  }
  if (options.allowNetwork !== false) {
    void resolveProjectAutoIconMeta({ ...options, rootPath: canonicalRoot, allowNetwork: true, refresh: true }).catch(() => undefined);
  }
  return { autoIcon: staleMeta?.icon ?? null, autoIconMeta: staleMeta };
}
