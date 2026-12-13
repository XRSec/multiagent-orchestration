/**
 * Purpose: SQLite polymorphic reference-counted ledger for Track T104 media_blobs and media_refs.
 * Context: Tracks partner-avatar, group-avatar, and reserved message-attachment references for shared media reuse.
 * Exports/Usage: Export MediaLedger from './media-ledger.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../db/sqlite-maintenance.ts, and ./avatar-value.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  type ManagedMediaImageRecord,
  type ManagedMediaRefRecord,
  type MediaImageExt,
  type MediaImageMimeType,
  type MediaRefKind,
} from '../contracts-media.ts';
import { withImmediateTransaction } from '../db/sqlite-maintenance.ts';
import { extractMediaHashFromAvatarUri } from './avatar-value.ts';

type SqlRow = Record<string, SQLOutputValue>;

export interface UpsertMediaBlobInput {
  readonly hash: string;
  readonly ext: MediaImageExt;
  readonly mimeType: MediaImageMimeType;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly label?: string | null;
  readonly now?: string;
}

export type LedgerDeleteResult =
  | { readonly deleted: true; readonly hash: string; readonly ext: MediaImageExt }
  | { readonly deleted: false; readonly reason: 'NOT_FOUND' | 'IN_USE'; readonly refCount: number };

function mapRefRow(row: SqlRow): ManagedMediaRefRecord {
  return {
    refKind: String(row.ref_kind) as MediaRefKind,
    refId: String(row.ref_id),
  };
}

function mapBlobRow(row: SqlRow, refs: readonly ManagedMediaRefRecord[]): ManagedMediaImageRecord {
  const hash = String(row.hash);
  const ext = String(row.ext) as MediaImageExt;
  return {
    hash,
    ext,
    mimeType: String(row.mime_type) as MediaImageMimeType,
    bytes: Number(row.bytes),
    width: typeof row.width === 'number' ? row.width : null,
    height: typeof row.height === 'number' ? row.height : null,
    label: typeof row.label === 'string' ? row.label : null,
    url: `mbot-media://blobs/${hash}.${ext}`,
    httpPath: `/api/media/blobs/${hash}.${ext}`,
    refCount: refs.length,
    refs,
    createdAt: String(row.created_at),
    lastAccessedAt: String(row.last_accessed_at),
  };
}

export class MediaLedger {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  hasBlob(hash: string): boolean {
    const row = this.#db.prepare('SELECT 1 AS ok FROM media_blobs WHERE hash = ?').get(hash);
    return Boolean(row);
  }

  listRefsForHash(hash: string): ManagedMediaRefRecord[] {
    const rows = this.#db
      .prepare('SELECT ref_kind, ref_id FROM media_refs WHERE hash = ? ORDER BY created_at ASC, ref_kind ASC, ref_id ASC')
      .all(hash) as SqlRow[];
    return rows.map(mapRefRow);
  }

  getBlob(hash: string): ManagedMediaImageRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM media_blobs WHERE hash = ?').get(hash) as SqlRow | undefined;
    if (!row) return undefined;
    return mapBlobRow(row, this.listRefsForHash(hash));
  }

  listBlobs(): ManagedMediaImageRecord[] {
    const rows = this.#db.prepare('SELECT * FROM media_blobs ORDER BY created_at DESC, hash ASC').all() as SqlRow[];
    if (rows.length === 0) return [];
    const allRefs = this.#db
      .prepare('SELECT hash, ref_kind, ref_id FROM media_refs ORDER BY created_at ASC, ref_kind ASC, ref_id ASC')
      .all() as SqlRow[];
    const refsByHash = new Map<string, ManagedMediaRefRecord[]>();
    for (const refRow of allRefs) {
      const hash = String(refRow.hash);
      const list = refsByHash.get(hash) ?? [];
      list.push(mapRefRow(refRow));
      refsByHash.set(hash, list);
    }
    return rows.map((row) => mapBlobRow(row, refsByHash.get(String(row.hash)) ?? []));
  }

  upsertBlob(input: UpsertMediaBlobInput): { readonly record: ManagedMediaImageRecord; readonly deduplicated: boolean } {
    const now = input.now ?? new Date().toISOString();
    const label = input.label?.trim() || null;
    return withImmediateTransaction(this.#db, () => {
      const existing = this.#db.prepare('SELECT hash, label FROM media_blobs WHERE hash = ?').get(input.hash) as
        | SqlRow
        | undefined;
      if (existing) {
        const nextLabel = typeof existing.label === 'string' && existing.label.length > 0 ? existing.label : label;
        this.#db
          .prepare('UPDATE media_blobs SET last_accessed_at = ?, label = ? WHERE hash = ?')
          .run(now, nextLabel, input.hash);
        return { record: this.getBlob(input.hash)!, deduplicated: true };
      }
      this.#db
        .prepare(
          `INSERT INTO media_blobs (hash, ext, mime_type, bytes, width, height, label, created_at, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.hash, input.ext, input.mimeType, input.bytes, input.width, input.height, label, now, now);
      return { record: this.getBlob(input.hash)!, deduplicated: false };
    });
  }

  touchBlobAccess(hash: string, now = new Date().toISOString()): void {
    this.#db.prepare('UPDATE media_blobs SET last_accessed_at = ? WHERE hash = ?').run(now, hash);
  }

  deleteBlob(hash: string): LedgerDeleteResult {
    return withImmediateTransaction(this.#db, () => {
      const existing = this.#db.prepare('SELECT ext FROM media_blobs WHERE hash = ?').get(hash) as SqlRow | undefined;
      if (!existing) return { deleted: false, reason: 'NOT_FOUND', refCount: 0 };
      const countRow = this.#db
        .prepare('SELECT COUNT(*) AS cnt FROM media_refs WHERE hash = ?')
        .get(hash) as { cnt?: unknown } | undefined;
      const refCount = Number(countRow?.cnt ?? 0);
      if (refCount > 0) return { deleted: false, reason: 'IN_USE', refCount };
      this.#db.prepare('DELETE FROM media_blobs WHERE hash = ?').run(hash);
      return { deleted: true, hash, ext: String(existing.ext) as MediaImageExt };
    });
  }

  setEntityMediaRef(refKind: MediaRefKind, refId: string, avatarUri: string | null | undefined): void {
    const hash = extractMediaHashFromAvatarUri(avatarUri);
    const now = new Date().toISOString();
    withImmediateTransaction(this.#db, () => {
      this.#db.prepare('DELETE FROM media_refs WHERE ref_kind = ? AND ref_id = ?').run(refKind, refId);
      if (!hash || !this.hasBlob(hash)) return;
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO media_refs (id, hash, ref_kind, ref_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(`mref_${randomUUID()}`, hash, refKind, refId, now);
    });
  }

  clearEntityMediaRef(refKind: MediaRefKind, refId: string): void {
    this.#db.prepare('DELETE FROM media_refs WHERE ref_kind = ? AND ref_id = ?').run(refKind, refId);
  }

  pruneMissingEntityRefs(refKind: MediaRefKind, activeRefIds: readonly string[]): number {
    if (activeRefIds.length === 0) {
      return Number(this.#db.prepare('DELETE FROM media_refs WHERE ref_kind = ?').run(refKind).changes);
    }
    const placeholders = activeRefIds.map(() => '?').join(', ');
    return Number(
      this.#db
        .prepare(`DELETE FROM media_refs WHERE ref_kind = ? AND ref_id NOT IN (${placeholders})`)
        .run(refKind, ...activeRefIds).changes,
    );
  }

  listAllBlobHashes(): Set<string> {
    const rows = this.#db.prepare('SELECT hash FROM media_blobs').all() as Array<{ hash?: unknown }>;
    return new Set(rows.map((r) => String(r.hash ?? '')).filter(Boolean));
  }
}
