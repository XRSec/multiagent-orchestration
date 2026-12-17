/**
 * Purpose: Four-tier avatar value parser, 9-hue FNV-1a palette resolver, Emoji grapheme validator, and built-in partner icon defaults.
 * Context: Shared across EntityAvatar, GroupAvatar, AvatarPickerDialog, and Partner/Group editors; never leaks raw mbot:// sentinels as text.
 * Exports/Usage: Export AVATAR_HUES, BUILTIN_AVATAR_ICON_IDS, parseAvatarValue, resolveAvatarHue, isSingleGraphemeEmoji, and hue/default helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import { AVATAR_HUES, type AvatarHue } from '../../types/index.ts';

export { AVATAR_HUES, type AvatarHue };

export const MEDIA_BLOB_URI_RE = /^mbot-media:\/\/blobs\/([0-9a-f]{64}\.(?:png|jpg|webp))$/;
export const BUILTIN_ICON_URI_RE = /^mbot:\/\/avatar\/icon\/([a-z0-9][a-z0-9-]{0,47})$/;
export const MAX_AVATAR_IMAGE_BYTES = 5 * 1024 * 1024;

export const BUILTIN_AVATAR_ICON_IDS = [
  'mbot',
  'x',
  'xiaohongshu',
  'github',
  'gemini',
  'spark',
  'code',
  'terminal',
  'server',
  'tunnel',
  'android',
  'desktop',
  'protocol',
  'shield',
  'audit',
  'dispatch',
  'orchestrator',
  'mail',
  'browser',
  'bridge',
  'aura',
  'book',
  'rocket',
  'group',
] as const;

export type BuiltinAvatarIconId = (typeof BUILTIN_AVATAR_ICON_IDS)[number];

const BUILTIN_ICON_SET = new Set<string>(BUILTIN_AVATAR_ICON_IDS);

export const DEFAULT_PARTNER_ICON_BY_ID: Readonly<Record<string, BuiltinAvatarIconId>> = {
  default: 'mbot',
  'default-agy': 'mbot',
  'default-claude': 'mbot',
  'x-intel': 'x',
  'xhs-intel': 'xiaohongshu',
  'github-monitor': 'github',
  'gemini-deep-research': 'gemini',
  'gemini-quick-intel': 'spark',
  'ops-steward': 'server',
  tunnelflow: 'tunnel',
  'sr-android': 'android',
  'sr-desktop': 'desktop',
  'sr-protocol': 'protocol',
  rea: 'shield',
  aura: 'aura',
  castor: 'bridge',
  cem: 'mail',
  prism: 'browser',
  'lead-orchestrator': 'orchestrator',
  'lead-code': 'code',
  'research-auditor': 'audit',
  'track-dispatcher': 'dispatch',
  'mtcode-demo': 'terminal',
};

export const AVATAR_HUE_LABELS: Readonly<Record<AvatarHue, string>> = {
  get red() { return i18n.t('common:avatar.hues.red'); },
  get orange() { return i18n.t('common:avatar.hues.orange'); },
  get amber() { return i18n.t('common:avatar.hues.amber'); },
  get green() { return i18n.t('common:avatar.hues.green'); },
  get teal() { return i18n.t('common:avatar.hues.teal'); },
  get blue() { return i18n.t('common:avatar.hues.blue'); },
  get violet() { return i18n.t('common:avatar.hues.violet'); },
  get pink() { return i18n.t('common:avatar.hues.pink'); },
  get graphite() { return i18n.t('common:avatar.hues.graphite'); },
};

export const CURATED_AVATAR_EMOJIS: readonly string[] = [
  '🤖', '🧠', '⚡', '🚀', '🛡️', '🔍', '🧭', '✨',
  '🔥', '💡', '🛠️', '📡', '🌐', '📚', '🎯', '🧩',
  '🦊', '🦉', '🐙', '🐳', '🐱', '🐼', '🐝', '🦄',
  '🎨', '🧪', '⚙️', '💎', '🌟', '📌', '🛰️', '💬',
];

export type ParsedAvatarValue =
  | { readonly kind: 'media'; readonly uri: string; readonly filename: string; readonly httpPath: string }
  | { readonly kind: 'icon'; readonly uri: string; readonly iconId: BuiltinAvatarIconId }
  | { readonly kind: 'emoji'; readonly emoji: string }
  | { readonly kind: 'initial' };

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const PROTOCOL_PREFIX_RE = /^(?:mbot:|mbot-media:|https?:|data:|file:|\/)/i;
const EMOJI_GLYPH_RE = /^(?:\p{Extended_Pictographic}|[#*0-9]\uFE0F?\u20E3)/u;

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

export function isAvatarHue(value: string | null | undefined): value is AvatarHue {
  return typeof value === 'string' && (AVATAR_HUES as readonly string[]).includes(value);
}

export function isBuiltinAvatarIconId(id: string): id is BuiltinAvatarIconId {
  return BUILTIN_ICON_SET.has(id);
}

export function buildBuiltinIconUri(iconId: BuiltinAvatarIconId): string {
  return `mbot://avatar/icon/${iconId}`;
}

export function resolvePartnerDefaultAvatar(partnerId: string | null | undefined): string | null {
  const key = (partnerId ?? '').trim();
  if (!key) return null;
  const iconId = DEFAULT_PARTNER_ICON_BY_ID[key];
  return iconId ? buildBuiltinIconUri(iconId) : null;
}

export function resolveAvatarHue(seed: string, explicit?: string | null): AvatarHue {
  if (isAvatarHue(explicit)) return explicit;
  const input = seed.trim() || 'mbot';
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return AVATAR_HUES[(hash >>> 0) % AVATAR_HUES.length];
}

export function getAvatarHueStyle(hue: AvatarHue): { readonly backgroundColor: string; readonly color: string } {
  return {
    backgroundColor: `var(--mbot-avatar-${hue}-bg)`,
    color: `var(--mbot-avatar-${hue}-fg)`,
  };
}

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (item) => item.segment);
  }
  return Array.from(text);
}

export function isSingleGraphemeEmoji(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (CONTROL_CHARS_RE.test(trimmed) || PROTOCOL_PREFIX_RE.test(trimmed)) return false;
  const graphemes = splitGraphemes(trimmed);
  if (graphemes.length !== 1) return false;
  return EMOJI_GLYPH_RE.test(graphemes[0]);
}

export function formatAvatarInitial(name: string | null | undefined, fallback = '?'): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed || PROTOCOL_PREFIX_RE.test(trimmed)) return fallback;
  const first = splitGraphemes(trimmed)[0];
  return first ? first.toUpperCase() : fallback;
}

export function parseAvatarValue(
  raw: string | null | undefined,
  fallbackPartnerId?: string | null,
): ParsedAvatarValue {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const effective = trimmed || (resolvePartnerDefaultAvatar(fallbackPartnerId) ?? '');
  if (!effective) return { kind: 'initial' };

  const mediaMatch = MEDIA_BLOB_URI_RE.exec(effective);
  if (mediaMatch) {
    const filename = mediaMatch[1];
    return { kind: 'media', uri: effective, filename, httpPath: `/api/media/blobs/${filename}` };
  }

  const iconMatch = BUILTIN_ICON_URI_RE.exec(effective);
  if (iconMatch && isBuiltinAvatarIconId(iconMatch[1])) {
    return { kind: 'icon', uri: effective, iconId: iconMatch[1] };
  }

  if (isSingleGraphemeEmoji(effective)) {
    return { kind: 'emoji', emoji: effective };
  }

  return { kind: 'initial' };
}
