/**
 * Purpose: Unified MediaService orchestrating content-addressed blob storage, SQLite ref counting, and orphan GC.
 * Context: Implements DaemonMediaFacade for /api/media/* HTTP routes and partner/group avatar reference syncing.
 * Exports/Usage: Export MediaService and MediaServiceOptions from './media-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:crypto, ./media-blob-store.ts, and ./media-ledger.ts.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ImportMediaFromUrlInputSchema,
  MAX_MEDIA_IMAGE_BYTES,
  MEDIA_HASH_RE,
  MediaError,
  ScanMediaIconsInputSchema,
  UploadMediaImageInputSchema,
  type DaemonMediaFacade,
  type DeleteMediaImageResult,
  type ImportMediaFromUrlInput,
  type ImportMediaFromUrlResult,
  type ManagedMediaImageRecord,
  type ReadMediaBlobResult,
  type ScanMediaIconsInput,
  type ScanMediaIconsResult,
  type UploadMediaImageInput,
  type UploadMediaImageResult,
} from '../contracts-media.ts';
import {
  MediaBlobStore,
  extractImageDimensions,
  mimeTypeFromMediaExt,
  sniffMediaImageType,
} from './media-blob-store.ts';
import { MediaLedger } from './media-ledger.ts';
import {
  fetchRemoteMediaForImport,
  scanRemoteMediaIcons,
  type RemoteMediaFetcherDeps,
} from './remote-media-fetcher.ts';

export interface MediaServiceOptions {
  readonly db: DatabaseSync;
  readonly stateDir: string;
  readonly remoteFetcherDeps?: RemoteMediaFetcherDeps;
}

const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,(.*)$/is;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64Image(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlMatch = DATA_URL_BASE64_RE.exec(trimmed);
  const base64Body = (dataUrlMatch ? dataUrlMatch[2] : trimmed).replace(/\s+/g, '');
  if (base64Body.length === 0 || base64Body.length % 4 !== 0 || !STRICT_BASE64_RE.test(base64Body)) {
    throw new MediaError(400, 'VALIDATION_ERROR', 'dataBase64 must be a valid base64-encoded image string.');
  }
  const decoded = Buffer.from(base64Body, 'base64');
  if (decoded.byteLength === 0) {
    throw new MediaError(400, 'VALIDATION_ERROR', 'Decoded image payload is empty.');
  }
  return decoded;
}

export class MediaService implements DaemonMediaFacade {
  readonly blobStore: MediaBlobStore;
  readonly ledger: MediaLedger;
  readonly #remoteFetcherDeps?: RemoteMediaFetcherDeps;

  constructor(options: MediaServiceOptions) {
    this.blobStore = new MediaBlobStore(options.stateDir);
    this.ledger = new MediaLedger(options.db);
    this.#remoteFetcherDeps = options.remoteFetcherDeps;
  }

  listMediaImages(): ManagedMediaImageRecord[] {
    return this.ledger.listBlobs();
  }

  async persistImageBytes(bytes: Buffer, label?: string): Promise<UploadMediaImageResult> {
    if (bytes.byteLength > MAX_MEDIA_IMAGE_BYTES) {
      throw new MediaError(
        413,
        'MEDIA_TOO_LARGE',
        `Image payload (${bytes.byteLength} bytes) exceeds 5 MiB limit.`,
      );
    }
    const sniffed = sniffMediaImageType(bytes);
    if (!sniffed) {
      throw new MediaError(
        400,
        'UNSUPPORTED_MEDIA_TYPE',
        'Unsupported or invalid image format; only PNG, JPEG, and WebP are allowed.',
      );
    }
    const hash = createHash('sha256').update(bytes).digest('hex');
    const dims = extractImageDimensions(bytes, sniffed.ext);
    await this.blobStore.writeBlob(bytes, hash, sniffed.ext);
    const { record, deduplicated } = this.ledger.upsertBlob({
      hash,
      ext: sniffed.ext,
      mimeType: sniffed.mimeType,
      bytes: bytes.byteLength,
      width: dims.width,
      height: dims.height,
      label,
    });
    return { image: record, deduplicated };
  }

  async uploadMediaImage(input: UploadMediaImageInput): Promise<UploadMediaImageResult> {
    const parsed = UploadMediaImageInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError(400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
    }
    const bytes = decodeBase64Image(parsed.data.dataBase64);
    return this.persistImageBytes(bytes, parsed.data.label);
  }

  async scanMediaIcons(input: ScanMediaIconsInput): Promise<ScanMediaIconsResult> {
    const parsed = ScanMediaIconsInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError(400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
    }
    return scanRemoteMediaIcons(parsed.data.url, this.#remoteFetcherDeps);
  }

  async importMediaFromUrl(input: ImportMediaFromUrlInput): Promise<ImportMediaFromUrlResult> {
    const parsed = ImportMediaFromUrlInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError(400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
    }
    const fetched = await fetchRemoteMediaForImport(parsed.data.url, this.#remoteFetcherDeps);
    const effectiveLabel = parsed.data.label?.trim() || fetched.suggestedLabel || undefined;
    if (fetched.kind === 'native-bytes') {
      const { image, deduplicated } = await this.persistImageBytes(fetched.bytes, effectiveLabel);
      return { saved: true, image, deduplicated };
    }
    return {
      saved: false,
      needsClientTranscode: true,
      dataUrl: fetched.dataUrl,
      mimeType: fetched.mimeType,
      suggestedLabel: effectiveLabel ?? null,
    };
  }

  async readMediaBlob(filename: string): Promise<ReadMediaBlobResult> {
    const { bytes, ext, hash } = await this.blobStore.readBlob(filename);
    this.ledger.touchBlobAccess(hash);
    return { bytes, ext, hash, mimeType: mimeTypeFromMediaExt(ext) };
  }

  async deleteMediaImage(hash: string): Promise<DeleteMediaImageResult> {
    if (!MEDIA_HASH_RE.test(hash)) {
      throw new MediaError(400, 'VALIDATION_ERROR', 'Media hash must be a 64-character lowercase hex SHA-256 digest.');
    }
    const outcome = this.ledger.deleteBlob(hash);
    if (!outcome.deleted) {
      if (outcome.reason === 'IN_USE') {
        throw new MediaError(
          409,
          'MEDIA_IN_USE',
          `Cannot delete media image ${hash} while referenced by ${outcome.refCount} entity(s).`,
          outcome.refCount,
        );
      }
      throw new MediaError(404, 'NOT_FOUND', `Media image not found: ${hash}`);
    }
    await this.blobStore.deleteBlobFile(hash, outcome.ext);
    return { deleted: true, hash };
  }

  syncPartnerAvatarRef(partnerId: string, avatar: string | null | undefined): void {
    this.ledger.setEntityMediaRef('partner-avatar', partnerId, avatar);
  }

  syncGroupAvatarRef(conversationId: string, avatar: string | null | undefined): void {
    this.ledger.setEntityMediaRef('group-avatar', conversationId, avatar);
  }

  clearPartnerAvatarRef(partnerId: string): void {
    this.ledger.clearEntityMediaRef('partner-avatar', partnerId);
  }

  clearGroupAvatarRef(conversationId: string): void {
    this.ledger.clearEntityMediaRef('group-avatar', conversationId);
  }

  pruneMissingPartnerRefs(activePartnerIds: readonly string[]): number {
    return this.ledger.pruneMissingEntityRefs('partner-avatar', activePartnerIds);
  }

  async cleanupOrphanBlobs(): Promise<{ readonly removedHashes: string[]; readonly removedFiles: number }> {
    const removedHashes: string[] = [];
    let removedFiles = 0;
    for (const blob of this.ledger.listBlobs()) {
      if (blob.refCount > 0) continue;
      const res = this.ledger.deleteBlob(blob.hash);
      if (res.deleted) {
        removedHashes.push(blob.hash);
        removedFiles += await this.blobStore.deleteBlobFile(blob.hash, res.ext);
      }
    }
    const knownHashes = this.ledger.listAllBlobHashes();
    for (const filename of await this.blobStore.listDiskBlobFiles()) {
      const hash = filename.slice(0, 64);
      const ext = filename.slice(65) as 'png' | 'jpg' | 'webp';
      if (!knownHashes.has(hash)) {
        removedFiles += await this.blobStore.deleteBlobFile(hash, ext);
      }
    }
    return { removedHashes, removedFiles };
  }
}
