/**
 * Purpose: Shared image attachment hook and pure clipboard/file helpers for ComposerBar and HeroComposer.
 * Context: Supports paste, drag-drop, and file picker for png/jpeg/webp/gif up to 6 images.
 * Exports/Usage: Export MAX_IMAGE_ATTACHMENTS, isSupportedImageMimeType, stripDataUrlPrefix, parseClipboardImageFiles, readImageAttachment, and useImageAttachments.
 * Prerequisites: React 19, ../../types/index.ts, ./imageAttachmentOptimize.ts.
 */
import {
  useCallback,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import { i18n } from '../../i18n/index.ts';
import {
  IMAGE_ATTACHMENT_MIME_TYPES,
  type ImageAttachment,
  type ImageAttachmentMimeType,
} from '../../types/index.ts';
import {
  optimizeImageFileIfNeeded,
  readPreserveOriginalImagePref,
  writePreserveOriginalImagePref,
  type OptimizeImageOptions,
} from './imageAttachmentOptimize.ts';

export const MAX_IMAGE_ATTACHMENTS = 6;

export interface ClipboardItemLike {
  readonly kind?: string;
  readonly type?: string;
  getAsFile?: () => File | null;
}

export interface ClipboardDataLike {
  readonly items?: ArrayLike<ClipboardItemLike> | null;
  readonly files?: ArrayLike<File> | null;
}

export function isSupportedImageMimeType(mimeType: string): mimeType is ImageAttachmentMimeType {
  return (IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mimeType.toLowerCase());
}

export function stripDataUrlPrefix(dataUrl: string): string {
  const commaIdx = dataUrl.indexOf(',');
  if (dataUrl.startsWith('data:') && commaIdx !== -1) {
    return dataUrl.slice(commaIdx + 1);
  }
  return dataUrl;
}

export function parseClipboardImageFiles(clipboardData: ClipboardDataLike | null | undefined): File[] {
  if (!clipboardData) return [];
  const collected: File[] = [];
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== 'file' || typeof item.getAsFile !== 'function') continue;
      const file = item.getAsFile();
      if (file && isSupportedImageMimeType(file.type)) {
        collected.push(file);
      }
    }
  }
  if (collected.length > 0 || !clipboardData.files) return collected;
  for (let i = 0; i < clipboardData.files.length; i += 1) {
    const file = clipboardData.files[i];
    if (file && isSupportedImageMimeType(file.type)) {
      collected.push(file);
    }
  }
  return collected;
}

function generateAttachmentId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export async function readImageAttachment(
  file: Blob & { readonly name?: string },
  options?: OptimizeImageOptions,
): Promise<ImageAttachment> {
  const mimeType = file.type.toLowerCase();
  if (!isSupportedImageMimeType(mimeType)) {
    throw new Error(i18n.t('composer:attachments.unsupportedTypeDetail', {
      type: file.type || i18n.t('composer:modelSelector.quota.unknown'),
    }));
  }
  const effectiveFile = await optimizeImageFileIfNeeded(file, options);
  const candidateMime = effectiveFile.type.toLowerCase();
  const effectiveMime: ImageAttachmentMimeType = isSupportedImageMimeType(candidateMime)
    ? candidateMime
    : mimeType;
  return new Promise<ImageAttachment>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error(i18n.t('composer:attachments.readDataError')));
        return;
      }
      const dataBase64 = stripDataUrlPrefix(reader.result);
      resolve({
        id: generateAttachmentId(),
        ...(effectiveFile.name ? { name: effectiveFile.name } : {}),
        mimeType: effectiveMime,
        dataBase64,
      });
    };
    reader.onerror = () => reject(reader.error ?? new Error(i18n.t('composer:attachments.readFileError')));
    reader.readAsDataURL(effectiveFile);
  });
}

function filterValidImageFiles(files: readonly File[]): { valid: File[]; rejectedCount: number } {
  const valid: File[] = [];
  let rejectedCount = 0;
  for (const file of files) {
    if (isSupportedImageMimeType(file.type)) valid.push(file);
    else rejectedCount += 1;
  }
  return { valid, rejectedCount };
}

async function appendImageFiles(params: {
  rawFiles: readonly File[];
  currentCount: number;
  preserveOriginal: boolean;
  onAppend: (items: ImageAttachment[]) => void;
  onError: (msg: string | null) => void;
}): Promise<void> {
  const { rawFiles, currentCount, preserveOriginal, onAppend, onError } = params;
  if (rawFiles.length === 0) return;
  const { valid, rejectedCount } = filterValidImageFiles(rawFiles);
  if (valid.length === 0) {
    if (rejectedCount > 0) onError(i18n.t('composer:attachments.supportedFormatsOnly'));
    return;
  }
  const slotsLeft = Math.max(0, MAX_IMAGE_ATTACHMENTS - currentCount);
  if (slotsLeft === 0) {
    onError(i18n.t('composer:attachments.maxImagesError', { max: MAX_IMAGE_ATTACHMENTS }));
    return;
  }
  const batch = valid.slice(0, slotsLeft);
  const truncated = valid.length > slotsLeft;
  try {
    const readItems = await Promise.all(batch.map((file) => readImageAttachment(file, { preserveOriginal })));
    onAppend(readItems);
    if (truncated) onError(i18n.t('composer:attachments.maxImagesTruncated', { max: MAX_IMAGE_ATTACHMENTS }));
    else if (rejectedCount > 0) onError(i18n.t('composer:attachments.skippedUnsupported'));
    else onError(null);
  } catch (err) {
    onError(err instanceof Error ? err.message : i18n.t('composer:attachments.readGenericError'));
  }
}

function useImageAttachmentHandlers(addFiles: (rawFiles: readonly File[]) => Promise<void>) {
  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      const files = parseClipboardImageFiles(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void addFiles(files);
    },
    [addFiles],
  );
  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer?.types?.includes('Files') || (event.dataTransfer?.files?.length ?? 0) > 0) {
      event.preventDefault();
    }
  }, []);
  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
      if (dropped.length === 0) return;
      event.preventDefault();
      void addFiles(dropped);
    },
    [addFiles],
  );
  const handleFileInput = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const selected = event.target.files ? Array.from(event.target.files) : [];
      event.target.value = '';
      if (selected.length > 0) void addFiles(selected);
    },
    [addFiles],
  );
  return { handlePaste, handleDragOver, handleDrop, handleFileInput };
}

export function useImageAttachments() {
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const attachmentsRef = useRef<ImageAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const [preserveOriginalImage, setPreserveOriginalState] = useState<boolean>(() => readPreserveOriginalImagePref());
  const preserveOriginalRef = useRef<boolean>(preserveOriginalImage);
  preserveOriginalRef.current = preserveOriginalImage;
  const [error, setError] = useState<string | null>(null);

  const setPreserveOriginalImage = useCallback((next: boolean) => {
    preserveOriginalRef.current = next;
    setPreserveOriginalState(next);
    writePreserveOriginalImagePref(next);
  }, []);
  const clearError = useCallback(() => setError(null), []);
  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => {
      const next = prev.filter((item) => item.id !== id);
      attachmentsRef.current = next;
      return next;
    });
    setError(null);
  }, []);
  const clearAttachments = useCallback(() => {
    attachmentsRef.current = [];
    setAttachments([]);
    setError(null);
  }, []);
  const addFiles = useCallback((rawFiles: readonly File[]) => {
    return appendImageFiles({
      rawFiles,
      currentCount: attachmentsRef.current.length,
      preserveOriginal: preserveOriginalRef.current,
      onAppend: (items) => setAttachments((prev) => {
        const next = [...prev, ...items].slice(0, MAX_IMAGE_ATTACHMENTS);
        attachmentsRef.current = next;
        return next;
      }),
      onError: setError,
    });
  }, []);
  const handlers = useImageAttachmentHandlers(addFiles);
  return { attachments, error, clearError, ...handlers, removeAttachment, clearAttachments, preserveOriginalImage, setPreserveOriginalImage };
}
