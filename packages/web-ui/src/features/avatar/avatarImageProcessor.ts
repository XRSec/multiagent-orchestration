/**
 * Purpose: Pure non-cropping avatar image validation, quality-only compression planner, clipboard extraction, and client transcoding.
 * Context: Powers AvatarCropCanvas and AvatarPickerDialog for direct local upload, Cmd/Ctrl+V paste, drag-drop, and URL icon import.
 * Exports/Usage: Export AvatarQualityPreset, size/MIME constants, planQualityCompression, prepareAvatarBase64ForUpload, transcodeDataUrlToLocalBase64, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./avatarValue.ts, ./avatarCropModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ScannedIconSource } from '../../types/index.ts';
import { MAX_AVATAR_IMAGE_BYTES } from './avatarValue.ts';
import { stripDataUrlPrefix } from './avatarCropModel.ts';

export type AvatarQualityPreset = 'auto' | 'original' | 'compact';

export const AVATAR_PASSTHROUGH_MAX_BYTES = 512 * 1024;
export const AVATAR_TARGET_MAX_BYTES = 4.5 * 1024 * 1024;
export const AVATAR_MAX_INPUT_BYTES = 20 * 1024 * 1024;

export const SUPPORTED_LOCAL_AVATAR_MIME_TYPES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon',
] as const;

const NATIVE_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SUPPORTED_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|ico)$/i;
const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|ico|bmp)$/i;
const COMPACT_MAX_EDGE = 1280;
const TINY_SVG_MIN_EDGE = 256;

const SOURCE_LABEL_KEYS: Readonly<Record<ScannedIconSource, string>> = {
  direct: 'common:avatar.processor.sources.direct',
  'apple-touch-icon': 'common:avatar.processor.sources.apple-touch-icon',
  manifest: 'common:avatar.processor.sources.manifest',
  'link-icon': 'common:avatar.processor.sources.link-icon',
  'og-image': 'common:avatar.processor.sources.og-image',
  'twitter-image': 'common:avatar.processor.sources.twitter-image',
  'favicon-probe': 'common:avatar.processor.sources.favicon-probe',
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon',
};

export interface QualityCompressionPlan {
  readonly action: 'passthrough' | 'reencode';
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly preferredMimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  readonly fallbackMimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  readonly qualitySteps: readonly number[];
}

export interface PreparedAvatarUpload {
  readonly dataBase64: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalBytes: number;
  readonly outputBytes: number;
  readonly passthrough: boolean;
}

export interface PrepareAvatarUploadParams {
  readonly file: File;
  readonly preset?: AvatarQualityPreset;
  readonly dataUrl?: string;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
}

function normalizeMimeType(mimeType?: string, fileName?: string): string {
  const raw = (mimeType ?? '').trim().toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (raw) return raw;
  const extMatch = /\.([a-z0-9]+)$/i.exec((fileName ?? '').trim());
  return extMatch ? (EXT_TO_MIME[extMatch[1].toLowerCase()] ?? '') : '';
}

function scaleToLongEdge(width: number, height: number, targetLongEdge: number): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const scale = targetLongEdge / Math.max(safeW, safeH);
  return { width: Math.max(1, Math.round(safeW * scale)), height: Math.max(1, Math.round(safeH * scale)) };
}

export function isNativeRasterMimeType(mimeType?: string, fileName?: string): boolean {
  return NATIVE_RASTER_MIMES.has(normalizeMimeType(mimeType, fileName));
}

export function canUseOriginalPreset(file: { readonly size: number; readonly type?: string; readonly name?: string }): boolean {
  return isNativeRasterMimeType(file.type, file.name) && file.size > 0 && file.size <= MAX_AVATAR_IMAGE_BYTES;
}

export function validateLocalAvatarFile(file: {
  readonly size: number; readonly type?: string; readonly name?: string;
}): string | null {
  const mime = normalizeMimeType(file.type, file.name);
  const hasValidMime = (SUPPORTED_LOCAL_AVATAR_MIME_TYPES as readonly string[]).includes(mime);
  const hasValidExt = SUPPORTED_EXT_RE.test((file.name ?? '').trim());
  if (!hasValidMime && !hasValidExt) return i18n.t('common:avatar.processor.invalidLocalFormat');
  if (!Number.isFinite(file.size) || file.size <= 0) return i18n.t('common:avatar.processor.emptyFile');
  if (file.size > AVATAR_MAX_INPUT_BYTES) return i18n.t('common:avatar.processor.maxInput20Mb');
  return null;
}

function planNativeRasterCompression(
  mime: 'image/png' | 'image/jpeg' | 'image/webp',
  bytes: number,
  width: number,
  height: number,
  preset: AvatarQualityPreset,
): QualityCompressionPlan {
  if (preset === 'original' && bytes <= MAX_AVATAR_IMAGE_BYTES) {
    return { action: 'passthrough', targetWidth: width, targetHeight: height, preferredMimeType: mime, qualitySteps: [] };
  }
  if (preset === 'auto' && bytes <= AVATAR_PASSTHROUGH_MAX_BYTES) {
    return { action: 'passthrough', targetWidth: width, targetHeight: height, preferredMimeType: mime, qualitySteps: [] };
  }
  if (preset === 'compact') {
    const dims = Math.max(width, height) > COMPACT_MAX_EDGE ? scaleToLongEdge(width, height, COMPACT_MAX_EDGE) : { width, height };
    return { action: 'reencode', targetWidth: dims.width, targetHeight: dims.height, preferredMimeType: 'image/webp', fallbackMimeType: 'image/jpeg', qualitySteps: [0.68, 0.54, 0.42] };
  }
  return { action: 'reencode', targetWidth: width, targetHeight: height, preferredMimeType: 'image/webp', fallbackMimeType: 'image/jpeg', qualitySteps: [0.82, 0.7, 0.56, 0.44] };
}

function planNonNativeCompression(
  mime: string,
  bytes: number,
  width: number,
  height: number,
  preset: AvatarQualityPreset,
): QualityCompressionPlan {
  const longEdge = Math.max(width, height);
  let dims = { width, height };
  if (mime === 'image/svg+xml' && longEdge < TINY_SVG_MIN_EDGE) {
    dims = scaleToLongEdge(width, height, TINY_SVG_MIN_EDGE);
  } else if (preset === 'compact' && longEdge > COMPACT_MAX_EDGE) {
    dims = scaleToLongEdge(width, height, COMPACT_MAX_EDGE);
  }
  const isCompact = preset === 'compact';
  const useLossy = isCompact || bytes > AVATAR_PASSTHROUGH_MAX_BYTES;
  return {
    action: 'reencode',
    targetWidth: dims.width,
    targetHeight: dims.height,
    preferredMimeType: useLossy ? 'image/webp' : 'image/png',
    fallbackMimeType: useLossy ? 'image/png' : 'image/webp',
    qualitySteps: isCompact ? [0.68, 0.54, 0.42] : [0.88, 0.72, 0.56],
  };
}

export function planQualityCompression(params: {
  readonly bytes: number;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly preset: AvatarQualityPreset;
}): QualityCompressionPlan {
  const mime = normalizeMimeType(params.mimeType);
  const safeW = Math.max(1, Math.round(params.width));
  const safeH = Math.max(1, Math.round(params.height));
  if (NATIVE_RASTER_MIMES.has(mime)) {
    return planNativeRasterCompression(mime as 'image/png' | 'image/jpeg' | 'image/webp', params.bytes, safeW, safeH, params.preset);
  }
  return planNonNativeCompression(mime, params.bytes, safeW, safeH, params.preset);
}

export function estimateBase64Bytes(dataBase64: string): number {
  const trimmed = stripDataUrlPrefix(dataBase64);
  if (!trimmed) return 0;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error(i18n.t('common:avatar.processor.readFailed')));
    reader.readAsDataURL(file);
  });
}

export function loadImageElement(src: string): Promise<{ readonly img: HTMLImageElement; readonly width: number; readonly height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width || TINY_SVG_MIN_EDGE;
      const height = img.naturalHeight || img.height || TINY_SVG_MIN_EDGE;
      resolve({ img, width, height });
    };
    img.onerror = () => reject(new Error(i18n.t('common:avatar.processor.decodeFailed')));
    img.src = src;
  });
}

function drawFullImageToCanvas(img: HTMLImageElement, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(i18n.t('common:avatar.processor.canvasUnsupported'));
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function extractDataUrlMime(dataUrl: string, fallbackMime: string): string {
  const match = /^data:([^;,]+)[;,]/i.exec(dataUrl);
  return match ? match[1].toLowerCase() : fallbackMime;
}

function tryEncodeCanvasSteps(
  canvas: HTMLCanvasElement,
  plan: QualityCompressionPlan,
): { readonly dataBase64: string; readonly mimeType: string; readonly outputBytes: number } {
  const mimes = plan.fallbackMimeType ? [plan.preferredMimeType, plan.fallbackMimeType] : [plan.preferredMimeType];
  const steps = plan.qualitySteps.length > 0 ? plan.qualitySteps : [0.82];
  let best = { dataBase64: '', mimeType: plan.preferredMimeType as string, outputBytes: Number.POSITIVE_INFINITY };

  for (const mime of mimes) {
    for (const quality of steps) {
      const dataUrl = canvas.toDataURL(mime, quality);
      const dataBase64 = stripDataUrlPrefix(dataUrl);
      const outputBytes = estimateBase64Bytes(dataBase64);
      const actualMime = extractDataUrlMime(dataUrl, mime);
      if (outputBytes < best.outputBytes) best = { dataBase64, mimeType: actualMime, outputBytes };
      if (outputBytes <= AVATAR_TARGET_MAX_BYTES) return { dataBase64, mimeType: actualMime, outputBytes };
    }
  }
  return best;
}

function encodeNonCroppingWithLimit(
  img: HTMLImageElement,
  plan: QualityCompressionPlan,
  originalBytes: number,
): PreparedAvatarUpload {
  let width = plan.targetWidth;
  let height = plan.targetHeight;
  let latest = tryEncodeCanvasSteps(drawFullImageToCanvas(img, width, height), plan);

  for (let attempt = 0; attempt < 6 && latest.outputBytes > AVATAR_TARGET_MAX_BYTES; attempt += 1) {
    const nextW = Math.max(64, Math.round(width * 0.78));
    const nextH = Math.max(64, Math.round((height * nextW) / width));
    if (nextW === width && nextH === height) break;
    width = nextW;
    height = nextH;
    latest = tryEncodeCanvasSteps(drawFullImageToCanvas(img, width, height), {
      ...plan, preferredMimeType: 'image/webp', fallbackMimeType: 'image/jpeg', qualitySteps: [0.68, 0.5, 0.38],
    });
  }
  return {
    dataBase64: latest.dataBase64, mimeType: latest.mimeType, width, height,
    originalBytes, outputBytes: latest.outputBytes, passthrough: false,
  };
}

async function resolveUploadSource(params: PrepareAvatarUploadParams): Promise<{
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly img?: HTMLImageElement;
}> {
  const dataUrl = params.dataUrl ?? (await readFileAsDataUrl(params.file));
  if (params.naturalWidth !== undefined && params.naturalHeight !== undefined) {
    return { dataUrl, width: params.naturalWidth, height: params.naturalHeight };
  }
  const loaded = await loadImageElement(dataUrl);
  return { dataUrl, width: loaded.width, height: loaded.height, img: loaded.img };
}

export async function prepareAvatarBase64ForUpload(params: PrepareAvatarUploadParams): Promise<PreparedAvatarUpload> {
  const source = await resolveUploadSource(params);
  const mime = normalizeMimeType(params.file.type, params.file.name);
  const plan = planQualityCompression({
    bytes: params.file.size, mimeType: mime, width: source.width, height: source.height, preset: params.preset ?? 'auto',
  });
  if (plan.action === 'passthrough') {
    const dataBase64 = stripDataUrlPrefix(source.dataUrl);
    return {
      dataBase64, mimeType: plan.preferredMimeType, width: plan.targetWidth, height: plan.targetHeight,
      originalBytes: params.file.size, outputBytes: estimateBase64Bytes(dataBase64), passthrough: true,
    };
  }
  const img = source.img ?? (await loadImageElement(source.dataUrl)).img;
  return encodeNonCroppingWithLimit(img, plan, params.file.size);
}

export async function transcodeDataUrlToLocalBase64(
  dataUrl: string,
  mimeType: string,
  preset: AvatarQualityPreset = 'auto',
): Promise<PreparedAvatarUpload> {
  const originalBytes = estimateBase64Bytes(dataUrl) || dataUrl.length;
  const loaded = await loadImageElement(dataUrl);
  const plan = planQualityCompression({
    bytes: originalBytes,
    mimeType: normalizeMimeType(mimeType) || extractDataUrlMime(dataUrl, 'image/png'),
    width: loaded.width,
    height: loaded.height,
    preset,
  });
  return encodeNonCroppingWithLimit(loaded.img, plan, originalBytes);
}

function findImageFileInItems(items: DataTransferItemList | undefined): File | null {
  if (!items) return null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item?.kind === 'file' && item.type.toLowerCase().startsWith('image/')) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  return null;
}

function findImageFileInList(files: FileList | undefined): File | null {
  if (!files) return null;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (file && (file.type.toLowerCase().startsWith('image/') || IMAGE_FILE_EXT_RE.test(file.name))) {
      return file;
    }
  }
  return null;
}

export function extractClipboardImageFile(clipboardData: DataTransfer | null | undefined): File | null {
  if (!clipboardData) return null;
  return findImageFileInItems(clipboardData.items) ?? findImageFileInList(clipboardData.files);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatScannedSourceLabel(source: ScannedIconSource): string {
  const key = SOURCE_LABEL_KEYS[source];
  return key ? i18n.t(key as never) : source;
}
