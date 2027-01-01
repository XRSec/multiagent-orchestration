/**
 * Purpose: Shared image attachment hook and pure clipboard/file helpers for ComposerBar and HeroComposer.
 * Context: Supports paste, drag-drop, and file picker for png/jpeg/webp/gif up to 6 images.
 * Exports/Usage: Export MAX_IMAGE_ATTACHMENTS, isSupportedImageMimeType, stripDataUrlPrefix, parseClipboardImageFiles, readImageAttachment, and useImageAttachments.
 * Prerequisites: React 19, ../../types/index.ts, ./imageAttachmentOptimize.ts.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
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

export interface ScopedImageAttachmentsState {
  readonly attachments: ImageAttachment[];
  readonly error: string | null;
}

const EMPTY_SCOPED_ATTACHMENTS: ScopedImageAttachmentsState = { attachments: [], error: null };
const MAX_ATTACHMENT_SCOPES = 64;
const scopedStates = new Map<string, ScopedImageAttachmentsState>();
const scopedListeners = new Map<string, Set<() => void>>();
let localScopeSeq = 0;

function notifyScopeListeners(scopeKey: string): void {
  scopedListeners.get(scopeKey)?.forEach((listener) => listener());
}

function subscribeScopeAttachments(scopeKey: string, listener: () => void): () => void {
  const group = scopedListeners.get(scopeKey) ?? new Set();
  scopedListeners.set(scopeKey, group);
  group.add(listener);
  return () => {
    group.delete(listener);
    if (group.size === 0) scopedListeners.delete(scopeKey);
  };
}

export function getScopedImageAttachmentsState(scopeKey: string): ScopedImageAttachmentsState {
  return scopedStates.get(scopeKey) ?? EMPTY_SCOPED_ATTACHMENTS;
}

function writeScopedState(scopeKey: string, next: ScopedImageAttachmentsState): void {
  const prev = getScopedImageAttachmentsState(scopeKey);
  if (prev.attachments === next.attachments && prev.error === next.error) return;
  if (next.attachments.length === 0 && next.error === null) {
    scopedStates.delete(scopeKey);
  } else {
    scopedStates.delete(scopeKey);
    scopedStates.set(scopeKey, next);
    while (scopedStates.size > MAX_ATTACHMENT_SCOPES) {
      const oldest = scopedStates.keys().next().value;
      if (oldest === undefined) break;
      scopedStates.delete(oldest);
    }
  }
  notifyScopeListeners(scopeKey);
}

export function appendScopedImageAttachments(scopeKey: string, items: readonly ImageAttachment[]): void {
  if (items.length === 0) return;
  const prev = getScopedImageAttachmentsState(scopeKey);
  const next = [...prev.attachments, ...items].slice(0, MAX_IMAGE_ATTACHMENTS);
  writeScopedState(scopeKey, { attachments: next, error: prev.error });
}

export function removeScopedImageAttachment(scopeKey: string, id: string): void {
  const prev = getScopedImageAttachmentsState(scopeKey);
  const next = prev.attachments.filter((item) => item.id !== id);
  writeScopedState(scopeKey, { attachments: next, error: null });
}

export function setScopedImageAttachmentsError(scopeKey: string, error: string | null): void {
  const prev = getScopedImageAttachmentsState(scopeKey);
  writeScopedState(scopeKey, { attachments: prev.attachments, error });
}

export function clearScopedImageAttachments(scopeKey: string): void {
  writeScopedState(scopeKey, EMPTY_SCOPED_ATTACHMENTS);
}

export function resetImageAttachmentsStore(): void {
  const keys = [...scopedStates.keys()];
  scopedStates.clear();
  for (const key of keys) notifyScopeListeners(key);
}

export function useImageAttachments(scopeKey?: string) {
  const localScopeRef = useRef<string | null>(null);
  if (localScopeRef.current === null) localScopeRef.current = `__local_img_${++localScopeSeq}`;
  const isExplicitScope = typeof scopeKey === 'string' && scopeKey.trim().length > 0;
  const effectiveScope = isExplicitScope ? scopeKey.trim() : localScopeRef.current;
  const subscribe = useCallback((listener: () => void) => subscribeScopeAttachments(effectiveScope, listener), [effectiveScope]);
  const snapshot = useSyncExternalStore(subscribe, () => getScopedImageAttachmentsState(effectiveScope), () => EMPTY_SCOPED_ATTACHMENTS);

  useEffect(() => {
    if (isExplicitScope) return undefined;
    const localKey = localScopeRef.current;
    return () => { if (localKey) clearScopedImageAttachments(localKey); };
  }, [isExplicitScope]);

  const [preserveOriginalImage, setPreserveOriginalState] = useState<boolean>(() => readPreserveOriginalImagePref());
  const preserveOriginalRef = useRef<boolean>(preserveOriginalImage);
  preserveOriginalRef.current = preserveOriginalImage;
  const setPreserveOriginalImage = useCallback((next: boolean) => {
    preserveOriginalRef.current = next;
    setPreserveOriginalState(next);
    writePreserveOriginalImagePref(next);
  }, []);
  const clearError = useCallback(() => setScopedImageAttachmentsError(effectiveScope, null), [effectiveScope]);
  const removeAttachment = useCallback((id: string) => removeScopedImageAttachment(effectiveScope, id), [effectiveScope]);
  const clearAttachments = useCallback(() => clearScopedImageAttachments(effectiveScope), [effectiveScope]);
  const addFiles = useCallback((rawFiles: readonly File[]) => {
    const targetScope = effectiveScope;
    return appendImageFiles({
      rawFiles,
      currentCount: getScopedImageAttachmentsState(targetScope).attachments.length,
      preserveOriginal: preserveOriginalRef.current,
      onAppend: (items) => appendScopedImageAttachments(targetScope, items),
      onError: (msg) => setScopedImageAttachmentsError(targetScope, msg),
    });
  }, [effectiveScope]);
  const handlers = useImageAttachmentHandlers(addFiles);
  return {
    attachments: snapshot.attachments, error: snapshot.error, clearError, ...handlers,
    removeAttachment, clearAttachments, preserveOriginalImage, setPreserveOriginalImage,
  };
}
