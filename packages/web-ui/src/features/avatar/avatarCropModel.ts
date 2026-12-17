/**
 * Purpose: Pure DOM-free circular avatar crop geometry, pan/zoom clamping, and upload validation helpers.
 * Context: Powers AvatarCropCanvas and AvatarPickerDialog while allowing deterministic Node unit tests.
 * Exports/Usage: Export crop constants, computeCoverScale, clampCropOffset, computeZoomStep, computeCanvasDrawRect, validateAvatarImageFile, stripDataUrlPrefix.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./avatarValue.ts.
 */
import { i18n } from '../../i18n/index.ts';
import { MAX_AVATAR_IMAGE_BYTES } from './avatarValue.ts';

export const CROP_VIEWPORT_SIZE = 240;
export const CROP_EXPORT_SIZE = 256;
export const CROP_MIN_ZOOM = 1;
export const CROP_MAX_ZOOM = 4;

export const ACCEPTED_AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
const ACCEPTED_EXT_RE = /\.(?:png|jpe?g|webp)$/i;

export interface CropOffset {
  readonly x: number;
  readonly y: number;
}

export interface CropDrawRect {
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

export function computeCoverScale(
  naturalWidth: number,
  naturalHeight: number,
  viewportSize: number = CROP_VIEWPORT_SIZE,
): number {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  return Math.max(viewportSize / safeW, viewportSize / safeH);
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return CROP_MIN_ZOOM;
  return Math.min(CROP_MAX_ZOOM, Math.max(CROP_MIN_ZOOM, zoom));
}

export function computeZoomStep(currentZoom: number, deltaY: number): number {
  const factor = deltaY > 0 ? -0.15 : deltaY < 0 ? 0.15 : 0;
  return Number(clampZoom(currentZoom + factor).toFixed(3));
}

export function clampCropOffset(params: {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly viewportSize?: number;
}): CropOffset {
  const viewportSize = params.viewportSize ?? CROP_VIEWPORT_SIZE;
  const safeZoom = clampZoom(params.zoom);
  const coverScale = computeCoverScale(params.naturalWidth, params.naturalHeight, viewportSize);
  const scaledW = Math.max(1, params.naturalWidth) * coverScale * safeZoom;
  const scaledH = Math.max(1, params.naturalHeight) * coverScale * safeZoom;
  const maxOffsetX = Math.max(0, (scaledW - viewportSize) / 2);
  const maxOffsetY = Math.max(0, (scaledH - viewportSize) / 2);
  const clampAxis = (val: number, max: number): number => {
    if (!Number.isFinite(val)) return 0;
    const clamped = Math.min(max, Math.max(-max, val));
    return clamped === 0 ? 0 : clamped;
  };
  return {
    x: clampAxis(params.x, maxOffsetX),
    y: clampAxis(params.y, maxOffsetY),
  };
}

export function computeCanvasDrawRect(params: {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly zoom: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly viewportSize?: number;
  readonly exportSize?: number;
}): CropDrawRect {
  const viewportSize = params.viewportSize ?? CROP_VIEWPORT_SIZE;
  const exportSize = params.exportSize ?? CROP_EXPORT_SIZE;
  const safeZoom = clampZoom(params.zoom);
  const coverScale = computeCoverScale(params.naturalWidth, params.naturalHeight, viewportSize);
  const clamped = clampCropOffset({
    x: params.offsetX,
    y: params.offsetY,
    zoom: safeZoom,
    naturalWidth: params.naturalWidth,
    naturalHeight: params.naturalHeight,
    viewportSize,
  });
  const ratio = exportSize / viewportSize;
  const dw = Math.max(1, params.naturalWidth) * coverScale * safeZoom * ratio;
  const dh = Math.max(1, params.naturalHeight) * coverScale * safeZoom * ratio;
  const dx = (exportSize - dw) / 2 + clamped.x * ratio;
  const dy = (exportSize - dh) / 2 + clamped.y * ratio;
  return { dx, dy, dw, dh };
}

export function validateAvatarImageFile(file: {
  readonly size: number;
  readonly type?: string;
  readonly name?: string;
}): string | null {
  const mime = (file.type ?? '').trim().toLowerCase();
  const hasValidMime = (ACCEPTED_AVATAR_MIME_TYPES as readonly string[]).includes(mime);
  const hasValidExt = ACCEPTED_EXT_RE.test((file.name ?? '').trim());
  if (!hasValidMime && !(mime === '' && hasValidExt)) {
    return i18n.t('common:avatar.crop.invalidFormat');
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return i18n.t('common:avatar.crop.emptyFile');
  }
  if (file.size > MAX_AVATAR_IMAGE_BYTES) {
    return i18n.t('common:avatar.crop.maxSize5Mb');
  }
  return null;
}

export function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf('base64,');
  return idx >= 0 ? dataUrl.slice(idx + 7).trim() : dataUrl.trim();
}
