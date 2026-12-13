/**
 * Purpose: Barrel exports for @multiagent/web-ui shared four-tier avatar system.
 * Context: Re-exports EntityAvatar, GroupAvatar, AvatarPickerDialog, AvatarCropCanvas, built-in icons, media cache, and pure models.
 * Exports/Usage: Import from '../avatar/index.ts' across partners, sidebar, and chat surfaces.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
export {
  AVATAR_HUES,
  AVATAR_HUE_LABELS,
  BUILTIN_AVATAR_ICON_IDS,
  BUILTIN_ICON_URI_RE,
  CURATED_AVATAR_EMOJIS,
  DEFAULT_PARTNER_ICON_BY_ID,
  MAX_AVATAR_IMAGE_BYTES,
  MEDIA_BLOB_URI_RE,
  buildBuiltinIconUri,
  formatAvatarInitial,
  getAvatarHueStyle,
  isAvatarHue,
  isBuiltinAvatarIconId,
  isSingleGraphemeEmoji,
  parseAvatarValue,
  resolveAvatarHue,
  resolvePartnerDefaultAvatar,
  splitGraphemes,
  type AvatarHue,
  type BuiltinAvatarIconId,
  type ParsedAvatarValue,
} from './avatarValue.ts';
export {
  AVATAR_ICON_CATEGORIES,
  BUILTIN_AVATAR_ICON_META,
  BuiltinAvatarIcon,
  renderBuiltinIconPrimitives,
  type AvatarIconCategoryId,
  type BuiltinAvatarIconMeta,
} from './builtinAvatarIcons.tsx';
export { EntityAvatar, type AvatarSize, type EntityAvatarProps } from './EntityAvatar.tsx';
export { GroupAvatar, pickGroupCollageMembers, type GroupAvatarProps } from './GroupAvatar.tsx';
export { AvatarCropCanvas, type AvatarCropCanvasProps } from './AvatarCropCanvas.tsx';
export {
  AVATAR_PICKER_TABS,
  AvatarPickerDialog,
  resolveInitialPickerTab,
  type AvatarPickerDialogProps,
  type AvatarPickerTabId,
} from './AvatarPickerDialog.tsx';
export {
  ACCEPTED_AVATAR_MIME_TYPES,
  CROP_EXPORT_SIZE,
  CROP_MAX_ZOOM,
  CROP_MIN_ZOOM,
  CROP_VIEWPORT_SIZE,
  clampCropOffset,
  clampZoom,
  computeCanvasDrawRect,
  computeCoverScale,
  computeZoomStep,
  stripDataUrlPrefix,
  validateAvatarImageFile,
  type CropDrawRect,
  type CropOffset,
} from './avatarCropModel.ts';
export {
  AVATAR_MAX_INPUT_BYTES,
  AVATAR_PASSTHROUGH_MAX_BYTES,
  AVATAR_TARGET_MAX_BYTES,
  SUPPORTED_LOCAL_AVATAR_MIME_TYPES,
  canUseOriginalPreset,
  estimateBase64Bytes,
  extractClipboardImageFile,
  formatByteSize,
  formatScannedSourceLabel,
  isNativeRasterMimeType,
  loadImageElement,
  planQualityCompression,
  prepareAvatarBase64ForUpload,
  readFileAsDataUrl,
  transcodeDataUrlToLocalBase64,
  validateLocalAvatarFile,
  type AvatarQualityPreset,
  type PrepareAvatarUploadParams,
  type PreparedAvatarUpload,
  type QualityCompressionPlan,
} from './avatarImageProcessor.ts';
export {
  clearMediaAvatarCache,
  fetchAuthenticatedMediaUrl,
  mediaUriToHttpPath,
  resolveDirectMediaUrl,
  resolveInitialMediaUrlState,
  shouldUseAuthenticatedBlobFetch,
  useResolvedMediaUrl,
  type ResolvedMediaUrlState,
} from './mediaAvatarCache.ts';
