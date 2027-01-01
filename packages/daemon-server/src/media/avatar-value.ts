/**
 * Purpose: Daemon-side avatar value validation re-exports and built-in partner default icon lookup.
 * Context: Bridges @multiagent/agent-bridge avatar protocol with bundled partner default vector icon sentinels.
 * Exports/Usage: Export avatar validators plus BUILTIN_PARTNER_DEFAULT_AVATARS and resolveBuiltinPartnerDefaultAvatar.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import {
  AVATAR_HUES,
  AvatarHueSchema,
  BUILTIN_AVATAR_ICON_RE,
  MANAGED_MEDIA_URI_RE,
  extractMediaHashFromAvatarUri,
  isBuiltinAvatarIcon,
  isManagedMediaUri,
  isSingleGraphemeEmoji,
  normalizeAvatarValue,
  resolveDefaultAvatarHue,
  validateAvatarValue,
  type AvatarHue,
  type AvatarValidationResult,
  type AvatarValueKind,
} from '@multiagent/agent-bridge/contracts';

export {
  AVATAR_HUES,
  BUILTIN_AVATAR_ICON_RE,
  MANAGED_MEDIA_URI_RE,
  extractMediaHashFromAvatarUri,
  isBuiltinAvatarIcon,
  isManagedMediaUri,
  isSingleGraphemeEmoji,
  normalizeAvatarValue,
  resolveDefaultAvatarHue,
  validateAvatarValue,
  type AvatarHue,
  type AvatarValidationResult,
  type AvatarValueKind,
};

export const BUILTIN_PARTNER_DEFAULT_AVATARS: Readonly<Record<string, string>> = {
  default: 'mbot://avatar/icon/mbot',
  'x-intel': 'mbot://avatar/icon/x',
  'xhs-intel': 'mbot://avatar/icon/xiaohongshu',
  'github-monitor': 'mbot://avatar/icon/github',
  'gemini-deep-research': 'mbot://avatar/icon/gemini',
  'gemini-quick-intel': 'mbot://avatar/icon/spark',
  'ops-steward': 'mbot://avatar/icon/server',
  tunnelflow: 'mbot://avatar/icon/tunnel',
  'sr-android': 'mbot://avatar/icon/android',
  'sr-desktop': 'mbot://avatar/icon/desktop',
  'sr-protocol': 'mbot://avatar/icon/protocol',
  'memory-curator': 'mbot://avatar/icon/shield',
  rea: 'mbot://avatar/icon/shield',
  aura: 'mbot://avatar/icon/aura',
  castor: 'mbot://avatar/icon/bridge',
  cem: 'mbot://avatar/icon/mail',
  prism: 'mbot://avatar/icon/browser',
  'lead-orchestrator': 'mbot://avatar/icon/orchestrator',
  'lead-code': 'mbot://avatar/icon/code',
  'research-auditor': 'mbot://avatar/icon/audit',
  'track-dispatcher': 'mbot://avatar/icon/dispatch',
  'mtcode-demo': 'mbot://avatar/icon/book',
};

export function resolveBuiltinPartnerDefaultAvatar(partnerId: string): string | null {
  return BUILTIN_PARTNER_DEFAULT_AVATARS[partnerId] ?? null;
}

export function resolvePartnerEffectiveAvatar(
  partnerId: string,
  explicitAvatar: string | null | undefined,
): string | null {
  const normalized = normalizeAvatarValue(explicitAvatar);
  if (normalized) return normalized;
  return resolveBuiltinPartnerDefaultAvatar(partnerId);
}

function sanitizeAvatarField(meta: Record<string, unknown>): void {
  const value = meta.avatar;
  if (value === null || value === undefined) return;
  const res = validateAvatarValue(value);
  if (!res.valid) throw new Error(res.error);
  meta.avatar = res.value;
}

function sanitizeAvatarColorField(meta: Record<string, unknown>): void {
  const value = meta.avatarColor;
  if (value === null || value === undefined) return;
  if (value === '') {
    meta.avatarColor = null;
    return;
  }
  if (!AvatarHueSchema.safeParse(value).success) {
    throw new Error('Invalid avatarColor hue.');
  }
}

export function sanitizeConversationAvatarMetaPatch(meta: Record<string, unknown> | undefined): void {
  if (!meta) return;
  if ('avatar' in meta) sanitizeAvatarField(meta);
  if ('avatarColor' in meta) sanitizeAvatarColorField(meta);
}
