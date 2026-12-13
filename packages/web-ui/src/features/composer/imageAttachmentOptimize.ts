/**
 * Purpose: Pure image downscale decision helpers, storage preference persistence, and browser canvas resize utility.
 * Context: Supports T3Code #52130 "preserve original image" toggle in composer attachments while remaining SSR/Node safe.
 * Exports/Usage: Export PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY, DEFAULT_IMAGE_MAX_EDGE_PX, readPreserveOriginalImagePref, writePreserveOriginalImagePref, shouldDownscaleImage, computeScaledImageDimensions, and optimizeImageFileIfNeeded.
 * Prerequisites: Browser Canvas/ImageBitmap optional at runtime; zero DOM dependencies for pure helpers.
 */
export const PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY = 'mbot.composer.preserveOriginalImage';
export const DEFAULT_IMAGE_MAX_EDGE_PX = 2048;

export interface StorageReadLike {
  getItem(key: string): string | null;
}

export interface StorageWriteLike {
  setItem(key: string, value: string): void;
}

export interface ShouldDownscaleImageParams {
  width: number;
  height: number;
  mimeType: string;
  preserveOriginal: boolean;
  maxEdgePx?: number;
}

export interface OptimizeImageOptions {
  preserveOriginal?: boolean;
  maxEdgePx?: number;
  quality?: number;
}

function resolveBrowserStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readPreserveOriginalImagePref(storage?: StorageReadLike | null): boolean {
  const target = storage === undefined ? resolveBrowserStorage() : storage;
  if (!target) return false;
  try {
    const raw = target.getItem(PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY);
    return raw === 'true' || raw === '1';
  } catch {
    return false;
  }
}

export function writePreserveOriginalImagePref(value: boolean, storage?: StorageWriteLike | null): void {
  const target = storage === undefined ? resolveBrowserStorage() : storage;
  if (!target) return;
  try {
    target.setItem(PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY, value ? 'true' : 'false');
  } catch {
    // Ignore storage quota or sandbox restriction errors.
  }
}

export function shouldDownscaleImage(params: ShouldDownscaleImageParams): boolean {
  const { width, height, mimeType, preserveOriginal, maxEdgePx = DEFAULT_IMAGE_MAX_EDGE_PX } = params;
  if (preserveOriginal) return false;
  if (mimeType.trim().toLowerCase() === 'image/gif') return false;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  if (!Number.isFinite(maxEdgePx) || maxEdgePx <= 0) return false;
  return Math.max(width, height) > maxEdgePx;
}

export function computeScaledImageDimensions(
  width: number,
  height: number,
  maxEdgePx = DEFAULT_IMAGE_MAX_EDGE_PX,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const safeW = Math.round(width);
  const safeH = Math.round(height);
  if (!Number.isFinite(maxEdgePx) || maxEdgePx <= 0) return { width: safeW, height: safeH };
  const longest = Math.max(width, height);
  if (longest <= maxEdgePx) return { width: safeW, height: safeH };
  const scale = maxEdgePx / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

export async function optimizeImageFileIfNeeded<T extends Blob & { readonly name?: string }>(
  file: T,
  options?: OptimizeImageOptions,
): Promise<T> {
  const preserveOriginal = Boolean(options?.preserveOriginal);
  const mimeType = file.type.toLowerCase();
  if (preserveOriginal || mimeType === 'image/gif') return file;
  if (typeof document === 'undefined' || typeof globalThis.createImageBitmap !== 'function') return file;
  const maxEdgePx = options?.maxEdgePx ?? DEFAULT_IMAGE_MAX_EDGE_PX;
  const quality = options?.quality ?? 0.9;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await globalThis.createImageBitmap(file);
    if (!shouldDownscaleImage({ width: bitmap.width, height: bitmap.height, mimeType, preserveOriginal, maxEdgePx })) {
      return file;
    }
    const targetSize = computeScaledImageDimensions(bitmap.width, bitmap.height, maxEdgePx);
    const canvas = document.createElement('canvas');
    canvas.width = targetSize.width;
    canvas.height = targetSize.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, targetSize.width, targetSize.height);
    const resized = await canvasToBlob(canvas, mimeType, quality);
    if (!resized || resized.size >= file.size) return file;
    return Object.assign(resized, file.name ? { name: file.name } : {}) as T;
  } catch {
    return file;
  } finally {
    bitmap?.close?.();
  }
}
