/**
 * Purpose: Frozen Track T104 media store, ledger, and HTTP facade contracts for @multiagent/daemon-server.
 * Context: Re-exported by ./contracts.ts for media blob storage, polymorphic ref counting, and /api/media/* routes.
 * Exports/Usage: Export MediaRefKind, ManagedMediaImageRecord, UploadMediaImageInputSchema, MediaError, and DaemonMediaFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and zod.
 */
import { z } from 'zod';

export const MEDIA_REF_KINDS = ['partner-avatar', 'group-avatar', 'message-attachment'] as const;
export type MediaRefKind = (typeof MEDIA_REF_KINDS)[number];
export const MediaRefKindSchema = z.enum(MEDIA_REF_KINDS);

export const MEDIA_IMAGE_EXTENSIONS = ['png', 'jpg', 'webp'] as const;
export type MediaImageExt = (typeof MEDIA_IMAGE_EXTENSIONS)[number];

export const MEDIA_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type MediaImageMimeType = (typeof MEDIA_IMAGE_MIME_TYPES)[number];

export const MAX_MEDIA_IMAGE_BYTES = 5 * 1024 * 1024;
export const MEDIA_BLOB_FILENAME_RE = /^[0-9a-f]{64}\.(?:png|jpg|webp)$/;
export const MEDIA_HASH_RE = /^[0-9a-f]{64}$/;

export interface ManagedMediaRefRecord {
  readonly refKind: MediaRefKind;
  readonly refId: string;
}

export interface ManagedMediaImageRecord {
  readonly hash: string;
  readonly ext: MediaImageExt;
  readonly mimeType: MediaImageMimeType;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly label: string | null;
  readonly url: string;
  readonly httpPath: string;
  readonly refCount: number;
  readonly refs: readonly ManagedMediaRefRecord[];
  readonly createdAt: string;
  readonly lastAccessedAt: string;
}

export const UploadMediaImageInputSchema = z.object({
  dataBase64: z.string().min(1),
  label: z.string().trim().max(120).optional(),
});

export type UploadMediaImageInput = z.input<typeof UploadMediaImageInputSchema>;

export interface UploadMediaImageResult {
  readonly image: ManagedMediaImageRecord;
  readonly deduplicated: boolean;
}

export interface ListMediaImagesResult {
  readonly images: readonly ManagedMediaImageRecord[];
}

export interface DeleteMediaImageResult {
  readonly deleted: true;
  readonly hash: string;
}

export interface ReadMediaBlobResult {
  readonly bytes: Buffer;
  readonly mimeType: MediaImageMimeType;
  readonly ext: MediaImageExt;
  readonly hash: string;
}

export const ScanMediaIconsInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
});

export type ScanMediaIconsInput = z.input<typeof ScanMediaIconsInputSchema>;

export const SCANNED_ICON_SOURCES = [
  'direct',
  'apple-touch-icon',
  'manifest',
  'link-icon',
  'og-image',
  'twitter-image',
  'favicon-probe',
] as const;

export type ScannedIconSource = (typeof SCANNED_ICON_SOURCES)[number];

export interface ScannedIconCandidate {
  readonly url: string;
  readonly source: ScannedIconSource;
  readonly mimeType: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly directImportable: boolean;
  readonly previewDataUrl: string | null;
  readonly label: string;
}

export interface ScanMediaIconsResult {
  readonly normalizedUrl: string;
  readonly mode: 'direct-image' | 'site-icons';
  readonly candidates: readonly ScannedIconCandidate[];
}

export const ImportMediaFromUrlInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  label: z.string().trim().max(120).optional(),
});

export type ImportMediaFromUrlInput = z.input<typeof ImportMediaFromUrlInputSchema>;

export type ImportMediaFromUrlResult =
  | {
      readonly saved: true;
      readonly image: ManagedMediaImageRecord;
      readonly deduplicated: boolean;
    }
  | {
      readonly saved: false;
      readonly needsClientTranscode: true;
      readonly dataUrl: string;
      readonly mimeType: string;
      readonly suggestedLabel: string | null;
    };

export type MediaErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'MEDIA_TOO_LARGE'
  | 'INVALID_MEDIA_FILENAME'
  | 'NOT_FOUND'
  | 'MEDIA_IN_USE'
  | 'NOT_IMPLEMENTED'
  | 'REMOTE_INVALID_URL'
  | 'SSRF_BLOCKED'
  | 'REMOTE_FETCH_FAILED';

export class MediaError extends Error {
  readonly status: number;
  readonly code: MediaErrorCode;
  readonly refCount?: number;

  constructor(status: number, code: MediaErrorCode, message: string, refCount?: number) {
    super(message);
    this.name = 'MediaError';
    this.status = status;
    this.code = code;
    if (refCount !== undefined) this.refCount = refCount;
  }
}

export interface DaemonMediaFacade {
  listMediaImages(): ManagedMediaImageRecord[];
  uploadMediaImage(input: UploadMediaImageInput): Promise<UploadMediaImageResult>;
  readMediaBlob(filename: string): Promise<ReadMediaBlobResult>;
  deleteMediaImage(hash: string): Promise<DeleteMediaImageResult>;
  scanMediaIcons?(input: ScanMediaIconsInput): Promise<ScanMediaIconsResult>;
  importMediaFromUrl?(input: ImportMediaFromUrlInput): Promise<ImportMediaFromUrlResult>;
}
