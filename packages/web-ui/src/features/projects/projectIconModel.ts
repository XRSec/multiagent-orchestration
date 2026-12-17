/**
 * Purpose: 4-in-1 project icon parser, validator, formatter, 12-hue palette resolver, and deterministic monogram fallback.
 * Context: Supports symbol:<Lucide>:<color>, emoji:<ch>, text:<1-2 chars>:<color>, and mbot-media://... matching backend ProjectStore rules.
 * Exports/Usage: Export PROJECT_ICON_COLORS, PROJECT_ICON_SYMBOLS, CURATED_PROJECT_EMOJIS, parseProjectIcon, format* helpers, and color styles.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zero runtime Node dependencies.
 */
import { i18n } from '../../i18n/index.ts';

export const PROJECT_ICON_COLORS = [
  'slate',
  'red',
  'orange',
  'amber',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'pink',
] as const;

export type ProjectIconColor = (typeof PROJECT_ICON_COLORS)[number];

export function getProjectIconColorLabel(color: ProjectIconColor): string {
  return i18n.t(`routines:projects.iconColors.${color}`);
}

export const PROJECT_ICON_COLOR_LABELS: Readonly<Record<ProjectIconColor, string>> = {
  get slate() { return getProjectIconColorLabel('slate'); },
  get red() { return getProjectIconColorLabel('red'); },
  get orange() { return getProjectIconColorLabel('orange'); },
  get amber() { return getProjectIconColorLabel('amber'); },
  get lime() { return getProjectIconColorLabel('lime'); },
  get green() { return getProjectIconColorLabel('green'); },
  get teal() { return getProjectIconColorLabel('teal'); },
  get cyan() { return getProjectIconColorLabel('cyan'); },
  get blue() { return getProjectIconColorLabel('blue'); },
  get indigo() { return getProjectIconColorLabel('indigo'); },
  get violet() { return getProjectIconColorLabel('violet'); },
  get pink() { return getProjectIconColorLabel('pink'); },
};

export const PROJECT_ICON_COLOR_TOKENS: Readonly<Record<ProjectIconColor, { readonly bg: string; readonly fg: string }>> = {
  slate: { bg: 'var(--mbot-avatar-graphite-bg)', fg: 'var(--mbot-avatar-graphite-fg)' },
  red: { bg: 'var(--mbot-avatar-red-bg)', fg: 'var(--mbot-avatar-red-fg)' },
  orange: { bg: 'var(--mbot-avatar-orange-bg)', fg: 'var(--mbot-avatar-orange-fg)' },
  amber: { bg: 'var(--mbot-avatar-amber-bg)', fg: 'var(--mbot-avatar-amber-fg)' },
  lime: { bg: 'var(--status-ok-soft)', fg: 'var(--status-ok)' },
  green: { bg: 'var(--mbot-avatar-green-bg)', fg: 'var(--mbot-avatar-green-fg)' },
  teal: { bg: 'var(--mbot-avatar-teal-bg)', fg: 'var(--mbot-avatar-teal-fg)' },
  cyan: { bg: 'var(--mbot-avatar-teal-bg)', fg: 'var(--status-awaiting)' },
  blue: { bg: 'var(--mbot-avatar-blue-bg)', fg: 'var(--mbot-avatar-blue-fg)' },
  indigo: { bg: 'var(--status-info-soft)', fg: 'var(--status-info)' },
  violet: { bg: 'var(--mbot-avatar-violet-bg)', fg: 'var(--mbot-avatar-violet-fg)' },
  pink: { bg: 'var(--mbot-avatar-pink-bg)', fg: 'var(--mbot-avatar-pink-fg)' },
};

export const PROJECT_ICON_SYMBOLS = [
  'Folder',
  'Code2',
  'Terminal',
  'Rocket',
  'Cpu',
  'Database',
  'Globe',
  'Layers',
  'Package',
  'Braces',
  'GitBranch',
  'Bot',
  'Sparkles',
  'Compass',
  'Shield',
  'Wrench',
  'BookOpen',
  'Flame',
  'Zap',
  'Box',
] as const;

export type ProjectIconSymbolName = (typeof PROJECT_ICON_SYMBOLS)[number];

export const CURATED_PROJECT_EMOJIS: readonly string[] = [
  '📁', '🚀', '⚡', '🧩', '🛠️', '🔬', '🌐', '📦',
  '🤖', '🧠', '💎', '🔥', '🌱', '🧭', '🛡️', '📚',
];

export type ParsedProjectIcon =
  | { readonly kind: 'symbol'; readonly symbolName: ProjectIconSymbolName; readonly color: string; readonly raw: string }
  | { readonly kind: 'emoji'; readonly emoji: string; readonly raw: string }
  | { readonly kind: 'text'; readonly text: string; readonly color: string; readonly raw: string | null; readonly isFallback: boolean }
  | { readonly kind: 'media'; readonly uri: string; readonly filename: string; readonly httpPath: string; readonly raw: string };

const SYMBOL_ICON_RE = /^symbol:([A-Za-z0-9_-]{1,64}):([A-Za-z0-9_#-]{1,32})$/;
const MEDIA_ICON_RE = /^mbot-media:\/\/blobs\/([0-9a-f]{64}\.(?:png|jpg|webp))$/;
const GENERIC_MEDIA_RE = /^mbot-media:\/\/([A-Za-z0-9._:/-]{1,256})$/;
const COLOR_TOKEN_RE = /^[A-Za-z0-9_#-]{1,32}$/;

const SYMBOL_BY_LOWER = new Map<string, ProjectIconSymbolName>(
  PROJECT_ICON_SYMBOLS.map((name) => [name.toLowerCase(), name]),
);
const COLOR_SET = new Set<string>(PROJECT_ICON_COLORS);

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (seg) => seg.segment);
  }
  return Array.from(text);
}

export function isProjectIconColor(value: string | null | undefined): value is ProjectIconColor {
  return typeof value === 'string' && COLOR_SET.has(value);
}

export function hashProjectColor(seed: string): ProjectIconColor {
  const input = seed.trim() || 'project';
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return PROJECT_ICON_COLORS[(hash >>> 0) % PROJECT_ICON_COLORS.length];
}

export function computeProjectMonogram(name: string, fallbackSeed = ''): string {
  const source = name.trim() || fallbackSeed.trim() || 'PR';
  const words = source.split(/[\s._/-]+/).filter((w) => w.length > 0);
  if (words.length >= 2) {
    const first = splitGraphemes(words[0])[0] ?? '';
    const second = splitGraphemes(words[1])[0] ?? '';
    const combined = `${first}${second}`.toUpperCase();
    if (combined.length > 0) return combined;
  }
  const graphemes = splitGraphemes(words[0] ?? source);
  return graphemes.slice(0, 2).join('').toUpperCase() || 'PR';
}

export function resolveProjectColorStyle(color: string): { readonly backgroundColor: string; readonly color: string } {
  if (isProjectIconColor(color)) {
    const token = PROJECT_ICON_COLOR_TOKENS[color];
    return { backgroundColor: token.bg, color: token.fg };
  }
  return { backgroundColor: 'var(--bg-chip)', color: 'var(--text-primary)' };
}

export function resolveSymbolName(rawName: string): ProjectIconSymbolName {
  return SYMBOL_BY_LOWER.get(rawName.trim().toLowerCase()) ?? 'Folder';
}

export function formatSymbolIcon(symbolName: ProjectIconSymbolName, color: ProjectIconColor): string {
  return `symbol:${symbolName}:${color}`;
}

export function formatEmojiIcon(emoji: string): string {
  const glyph = splitGraphemes(emoji.trim()).slice(0, 2).join('');
  return `emoji:${glyph || '📁'}`;
}

export function formatTextIcon(text: string, color: ProjectIconColor): string {
  const clean = text.replace(/:/g, '').trim();
  const chars = splitGraphemes(clean).slice(0, 2).join('').toUpperCase() || 'PR';
  return `text:${chars}:${color}`;
}

export function formatMediaIcon(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed || trimmed.includes('..') || !GENERIC_MEDIA_RE.test(trimmed)) return null;
  return trimmed;
}

export function parseProjectIcon(
  rawIcon: string | null | undefined,
  projectName: string,
  seed?: string,
): ParsedProjectIcon {
  const trimmed = typeof rawIcon === 'string' ? rawIcon.trim() : '';
  if (trimmed) {
    const symMatch = SYMBOL_ICON_RE.exec(trimmed);
    if (symMatch) {
      return { kind: 'symbol', symbolName: resolveSymbolName(symMatch[1]), color: symMatch[2], raw: trimmed };
    }
    const mediaBlob = MEDIA_ICON_RE.exec(trimmed);
    if (mediaBlob) {
      return {
        kind: 'media',
        uri: trimmed,
        filename: mediaBlob[1],
        httpPath: `/api/media/blobs/${mediaBlob[1]}`,
        raw: trimmed,
      };
    }
    if (GENERIC_MEDIA_RE.test(trimmed) && !trimmed.includes('..')) {
      const slug = trimmed.slice('mbot-media://'.length);
      return { kind: 'media', uri: trimmed, filename: slug, httpPath: `/api/media/${slug}`, raw: trimmed };
    }
    if (trimmed.startsWith('emoji:')) {
      const glyph = trimmed.slice('emoji:'.length).trim();
      if (glyph && splitGraphemes(glyph).length <= 4) {
        return { kind: 'emoji', emoji: glyph, raw: trimmed };
      }
    }
    if (trimmed.startsWith('text:')) {
      const parts = trimmed.split(':');
      if (parts.length === 3 && parts[1].trim() && COLOR_TOKEN_RE.test(parts[2])) {
        const chars = splitGraphemes(parts[1].trim()).slice(0, 2).join('');
        return { kind: 'text', text: chars, color: parts[2], raw: trimmed, isFallback: false };
      }
    }
  }
  const resolvedSeed = seed?.trim() || projectName.trim() || 'project';
  return {
    kind: 'text',
    text: computeProjectMonogram(projectName, resolvedSeed),
    color: hashProjectColor(resolvedSeed),
    raw: null,
    isFallback: true,
  };
}
