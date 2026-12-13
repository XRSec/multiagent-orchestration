/**
 * Purpose: Frozen four-tier avatar value protocol, 9-hue palette, and deterministic FNV-1a hue helpers.
 * Context: Shared upstream across @multiagent/agent-bridge, @multiagent/daemon-server, and @multiagent/web-ui.
 * Exports/Usage: Export AVATAR_HUES, AvatarHue, regexes, emoji validator, normalizeAvatarValue, and validateAvatarValue.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and zod.
 */
import { z } from 'zod';

export const AVATAR_HUES = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
  'graphite',
] as const;

export type AvatarHue = (typeof AVATAR_HUES)[number];
export const AvatarHueSchema = z.enum(AVATAR_HUES);

export const NullableAvatarHueSchema = AvatarHueSchema.nullable();

export const MANAGED_MEDIA_URI_RE = /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpg|webp)$/;
export const ManagedMediaUriRegex = MANAGED_MEDIA_URI_RE;

export const BUILTIN_AVATAR_ICON_RE = /^mbot:\/\/avatar\/icon\/[a-z0-9][a-z0-9-]{0,47}$/;
export const BuiltinAvatarIconRegex = BUILTIN_AVATAR_ICON_RE;

const MEDIA_HASH_EXTRACT_RE = /^mbot-media:\/\/blobs\/([0-9a-f]{64})\.(?:png|jpg|webp)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SINGLE_EMOJI_RE =
  /^(?:[\p{Extended_Pictographic}]|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3)(?:[\u200D\uFE0E\uFE0F\u20E3\p{Emoji_Modifier}\p{Extended_Pictographic}\u{E0020}-\u{E007F}])*$/u;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

export type AvatarValueKind = 'empty' | 'media' | 'icon' | 'emoji';

export type AvatarValidationResult =
  | { readonly valid: true; readonly kind: AvatarValueKind; readonly value: string | null }
  | { readonly valid: false; readonly error: string };

export function isManagedMediaUri(value: string): boolean {
  return MANAGED_MEDIA_URI_RE.test(value);
}

export function isBuiltinAvatarIcon(value: string): boolean {
  return BUILTIN_AVATAR_ICON_RE.test(value);
}

export function isSingleGraphemeEmoji(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  if (CONTROL_CHAR_RE.test(value) || /\s/.test(value)) return false;
  const segments = Array.from(GRAPHEME_SEGMENTER.segment(value));
  if (segments.length !== 1) return false;
  return SINGLE_EMOJI_RE.test(segments[0].segment);
}

export function validateAvatarValue(raw: unknown): AvatarValidationResult {
  if (raw === null || raw === undefined) {
    return { valid: true, kind: 'empty', value: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, error: 'Avatar must be a string or null.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, kind: 'empty', value: null };
  }
  if (isManagedMediaUri(trimmed)) {
    return { valid: true, kind: 'media', value: trimmed };
  }
  if (isBuiltinAvatarIcon(trimmed)) {
    return { valid: true, kind: 'icon', value: trimmed };
  }
  if (isSingleGraphemeEmoji(trimmed)) {
    return { valid: true, kind: 'emoji', value: trimmed };
  }
  return {
    valid: false,
    error: 'Avatar must be a managed mbot-media:// blob URI, mbot://avatar/icon/<id>, single emoji, or empty.',
  };
}

export function normalizeAvatarValue(raw: unknown): string | null {
  const result = validateAvatarValue(raw);
  return result.valid ? result.value : null;
}

export function extractMediaHashFromAvatarUri(avatar: string | null | undefined): string | null {
  if (typeof avatar !== 'string') return null;
  const match = MEDIA_HASH_EXTRACT_RE.exec(avatar.trim());
  return match ? match[1] : null;
}

export function resolveDefaultAvatarHue(seed: string): AvatarHue {
  const normalized = seed.trim().toLowerCase() || 'mbot';
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return AVATAR_HUES[(hash >>> 0) % AVATAR_HUES.length];
}

export const AvatarValueSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length > 0 && validateAvatarValue(value).valid, {
    message: 'Avatar must be a managed mbot-media:// blob URI, mbot://avatar/icon/<id>, or single emoji.',
  });

export const NullableAvatarValueSchema = z
  .union([z.null(), z.string()])
  .transform((value, ctx): string | null => {
    const result = validateAvatarValue(value);
    if (!result.valid) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
      return z.NEVER;
    }
    return result.value;
  });
