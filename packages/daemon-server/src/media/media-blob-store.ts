/**
 * Purpose: Content-addressed disk storage (<stateDir>/media/blobs/), magic-byte MIME sniffing, and image dimension inspection.
 * Context: Provides atomic SHA-256 deduplicated blob writes and path-traversal-safe blob reads for Track T104.
 * Exports/Usage: Export MediaBlobStore, sniffMediaImageType, and extractImageDimensions from './media-blob-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts-media.ts.
 */
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MEDIA_BLOB_FILENAME_RE,
  MEDIA_IMAGE_EXTENSIONS,
  MediaError,
  type MediaImageExt,
  type MediaImageMimeType,
} from '../contracts-media.ts';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export interface SniffedMediaType {
  readonly ext: MediaImageExt;
  readonly mimeType: MediaImageMimeType;
}

export interface ImageDimensions {
  readonly width: number | null;
  readonly height: number | null;
}

function matchesPrefix(bytes: Buffer, prefix: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

export function sniffMediaImageType(bytes: Buffer): SniffedMediaType | null {
  if (matchesPrefix(bytes, PNG_MAGIC)) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (matchesPrefix(bytes, JPEG_MAGIC)) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (bytes.byteLength >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

function readPngDimensions(bytes: Buffer): ImageDimensions {
  if (bytes.byteLength < 24 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    return { width: null, height: null };
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function readWebpDimensions(bytes: Buffer): ImageDimensions {
  if (bytes.byteLength < 16) return { width: null, height: null };
  const chunk = bytes.toString('ascii', 12, 16);
  if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X' && bytes.byteLength >= 30) {
    return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  }
  return { width: null, height: null };
}

function skipJpegPadding(bytes: Buffer, start: number): number {
  let offset = start;
  while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
  return offset;
}

function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

function readJpegDimensions(bytes: Buffer): ImageDimensions {
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    offset = skipJpegPadding(bytes, offset);
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (isStandaloneJpegMarker(marker)) continue;
    const segLen = offset + 2 <= bytes.byteLength ? bytes.readUInt16BE(offset) : 0;
    if (segLen < 2 || offset + segLen > bytes.byteLength) break;
    if (JPEG_SOF_MARKERS.has(marker) && segLen >= 7) {
      return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    offset += segLen;
  }
  return { width: null, height: null };
}

export function extractImageDimensions(bytes: Buffer, ext: MediaImageExt): ImageDimensions {
  if (ext === 'png') return readPngDimensions(bytes);
  if (ext === 'webp') return readWebpDimensions(bytes);
  return readJpegDimensions(bytes);
}

export function mimeTypeFromMediaExt(ext: MediaImageExt): MediaImageMimeType {
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg') return 'image/jpeg';
  return 'image/webp';
}

export class MediaBlobStore {
  readonly blobsDir: string;

  constructor(stateDir: string) {
    this.blobsDir = path.resolve(stateDir, 'media', 'blobs');
  }

  resolveBlobPath(filename: string): string {
    if (!MEDIA_BLOB_FILENAME_RE.test(filename)) {
      throw new MediaError(400, 'INVALID_MEDIA_FILENAME', 'Invalid media blob filename.');
    }
    const candidate = path.resolve(this.blobsDir, filename);
    if (!candidate.startsWith(`${this.blobsDir}${path.sep}`)) {
      throw new MediaError(400, 'INVALID_MEDIA_FILENAME', 'Media blob path escapes store root.');
    }
    return candidate;
  }

  async writeBlob(bytes: Buffer, hash: string, ext: MediaImageExt): Promise<string> {
    const filename = `${hash}.${ext}`;
    const targetPath = this.resolveBlobPath(filename);
    await fs.mkdir(this.blobsDir, { recursive: true });
    if (fsSync.existsSync(targetPath)) return targetPath;
    const tempPath = path.join(this.blobsDir, `.tmp-${hash}-${randomUUID()}`);
    try {
      await fs.writeFile(tempPath, bytes);
      if (fsSync.existsSync(targetPath)) {
        await fs.rm(tempPath, { force: true });
        return targetPath;
      }
      await fs.rename(tempPath, targetPath);
      return targetPath;
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async readBlob(filename: string): Promise<{ bytes: Buffer; ext: MediaImageExt; hash: string }> {
    const targetPath = this.resolveBlobPath(filename);
    try {
      const bytes = await fs.readFile(targetPath);
      const dotIdx = filename.indexOf('.');
      const hash = filename.slice(0, dotIdx);
      const ext = filename.slice(dotIdx + 1) as MediaImageExt;
      return { bytes, ext, hash };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new MediaError(404, 'NOT_FOUND', `Media blob not found: ${filename}`);
      }
      throw error;
    }
  }

  async deleteBlobFile(hash: string, ext?: MediaImageExt): Promise<number> {
    const exts = ext ? [ext] : MEDIA_IMAGE_EXTENSIONS;
    let removed = 0;
    for (const candidateExt of exts) {
      const targetPath = this.resolveBlobPath(`${hash}.${candidateExt}`);
      if (fsSync.existsSync(targetPath)) {
        await fs.rm(targetPath, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  async listDiskBlobFiles(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.blobsDir, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && MEDIA_BLOB_FILENAME_RE.test(e.name)).map((e) => e.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
