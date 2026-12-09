/**
 * Purpose: Incremental (filePath, mtimeMs, size) usage scan cache with optional lightweight disk persistence.
 * Context: Keeps repeated Settings Usage tab queries < 50ms even across hundreds of AGY .db and Claude .jsonl files.
 * Exports/Usage: Export UsageScanCache and FileFingerprint helpers from './usage-scan-cache.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts, ./agy-usage-reader.ts, ./claude-usage-reader.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readAgyDatabaseUsage } from './agy-usage-reader.ts';
import { readClaudeJsonlUsage } from './claude-usage-reader.ts';
import type { RawUsageRecord, UsageScanStats, UsageSourceFile } from './types.ts';

const CACHE_VERSION = 2;
const CACHE_FILE_NAME = 'usage-scan-cache.json';

interface CachedUsageEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly walSignature: string;
  readonly records: readonly RawUsageRecord[] | null;
}

interface DiskCachePayload {
  readonly version: number;
  readonly entries: Record<string, CachedUsageEntry>;
}

export interface ScanCacheResult {
  readonly records: readonly RawUsageRecord[];
  readonly stats: UsageScanStats;
}

interface FileStatSnapshot {
  readonly mtimeMs: number;
  readonly size: number;
  readonly walSignature: string;
}

function statUsageSourceFile(file: UsageSourceFile): FileStatSnapshot | null {
  try {
    const stat = fs.statSync(file.filePath);
    let walSignature = '-';
    if (file.provider === 'agy') {
      try {
        const wal = fs.statSync(`${file.filePath}-wal`);
        walSignature = `${wal.size}:${Math.trunc(wal.mtimeMs)}`;
      } catch {
        // No WAL file currently present.
      }
    }
    return { mtimeMs: stat.mtimeMs, size: stat.size, walSignature };
  } catch {
    return null;
  }
}

function isCacheEntryFresh(entry: CachedUsageEntry | undefined, stat: FileStatSnapshot): boolean {
  if (!entry) return false;
  return entry.mtimeMs === stat.mtimeMs && entry.size === stat.size && entry.walSignature === stat.walSignature;
}

function readSourceRecords(file: UsageSourceFile, fallbackTimestampMs: number): RawUsageRecord[] | null {
  if (file.provider === 'agy') return readAgyDatabaseUsage(file, fallbackTimestampMs);
  return readClaudeJsonlUsage(file);
}

function isValidCachedEntry(entry: unknown): entry is CachedUsageEntry {
  if (!entry || typeof entry !== 'object') return false;
  const c = entry as Partial<CachedUsageEntry>;
  const validRecords = c.records === null || Array.isArray(c.records);
  return typeof c.mtimeMs === 'number' && typeof c.size === 'number' && typeof c.walSignature === 'string' && validRecords;
}

export class UsageScanCache {
  readonly #entries = new Map<string, CachedUsageEntry>();
  readonly #diskPath: string | null;
  #loadedFromDisk = false;

  constructor(options?: { readonly stateDir?: string; readonly disableDiskCache?: boolean }) {
    this.#diskPath =
      options?.stateDir && !options.disableDiskCache
        ? path.join(options.stateDir, CACHE_FILE_NAME)
        : null;
  }

  #ensureDiskLoaded(): void {
    if (this.#loadedFromDisk || !this.#diskPath) {
      this.#loadedFromDisk = true;
      return;
    }
    this.#loadedFromDisk = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#diskPath, 'utf8')) as Partial<DiskCachePayload>;
      if (parsed.version !== CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') return;
      for (const [filePath, entry] of Object.entries(parsed.entries)) {
        if (isValidCachedEntry(entry)) this.#entries.set(filePath, entry);
      }
    } catch {
      // Ignore missing or corrupt disk cache; rebuilt transparently.
    }
  }

  #persistToDisk(): void {
    if (!this.#diskPath) return;
    try {
      const payload: DiskCachePayload = {
        version: CACHE_VERSION,
        entries: Object.fromEntries(this.#entries.entries()),
      };
      fs.mkdirSync(path.dirname(this.#diskPath), { recursive: true });
      const tmpPath = `${this.#diskPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.#diskPath);
    } catch {
      // Disk cache persistence is best-effort.
    }
  }

  #scanOneFile(
    file: UsageSourceFile,
    forceRescan: boolean,
  ): { readonly records: readonly RawUsageRecord[] | null; readonly hit: boolean; readonly rescanned: boolean } {
    const stat = statUsageSourceFile(file);
    if (!stat) return { records: null, hit: false, rescanned: false };
    const cached = this.#entries.get(file.filePath);
    if (!forceRescan && isCacheEntryFresh(cached, stat)) {
      return { records: cached!.records, hit: true, rescanned: false };
    }
    const parsed = readSourceRecords(file, stat.mtimeMs);
    this.#entries.set(file.filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      walSignature: stat.walSignature,
      records: parsed,
    });
    return { records: parsed, hit: false, rescanned: true };
  }

  #pruneRemoved(activePaths: ReadonlySet<string>): boolean {
    let pruned = false;
    for (const cachedPath of [...this.#entries.keys()]) {
      if (!activePaths.has(cachedPath)) {
        this.#entries.delete(cachedPath);
        pruned = true;
      }
    }
    return pruned;
  }

  scan(files: readonly UsageSourceFile[], options?: { readonly forceRescan?: boolean }): ScanCacheResult {
    const startedAt = performance.now();
    this.#ensureDiskLoaded();
    const forceRescan = options?.forceRescan === true;
    const activePaths = new Set<string>();
    const allRecords: RawUsageRecord[] = [];
    let cacheHits = 0;
    let rescannedFiles = 0;
    let skippedFiles = 0;

    for (const file of files) {
      activePaths.add(file.filePath);
      const outcome = this.#scanOneFile(file, forceRescan);
      if (outcome.hit) cacheHits += 1;
      if (outcome.rescanned) rescannedFiles += 1;
      if (outcome.records === null) skippedFiles += 1;
      else allRecords.push(...outcome.records);
    }

    const pruned = this.#pruneRemoved(activePaths);
    if (rescannedFiles > 0 || pruned) this.#persistToDisk();

    return {
      records: allRecords,
      stats: {
        scannedFiles: files.length,
        cacheHits,
        rescannedFiles,
        skippedFiles,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      },
    };
  }
}
