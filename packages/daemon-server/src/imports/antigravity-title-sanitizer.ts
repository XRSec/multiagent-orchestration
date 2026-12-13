/**
 * Purpose: Sanitizer for imported Antigravity session titles with context-block stripping and grapheme-safe truncation.
 * Context: Strips leading XML/MBot wrapper blocks from raw summary titles and caps display length without splitting emoji/CJK clusters (Orca #65322, #65476).
 * Exports/Usage: Export sanitizeImportedSessionTitle and truncateGraphemes from './antigravity-title-sanitizer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with Intl.Segmenter support.
 */

const DEFAULT_MAX_GRAPHEMES = 80;

const CONTEXT_BLOCK_TAGS = [
  'group_blackboard',
  'epoch_handoff',
  'group_roster',
  'task_brief',
  'perceived_intent',
  'system-reminder',
  'companion_brief',
  'CONTEXT_SUMMARY',
  'ADDITIONAL_METADATA',
  'SYSTEM_MESSAGE',
] as const;

const PAIRED_CONTEXT_BLOCK_RES = CONTEXT_BLOCK_TAGS.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'),
);

const UNCLOSED_LEADING_BLOCK_RE = new RegExp(
  `^\\s*<(?:${CONTEXT_BLOCK_TAGS.join('|')})\\b[^>]*>[\\s\\S]*$`,
  'i',
);

const USER_REQUEST_TAG_RE = /<\/?USER_REQUEST\b[^>]*>/gi;
const LEADING_MBOT_CONTEXT_RE = /^\s*\[MBot Context\][^\n]*(?:\n+|$)/i;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function stripContextWrappers(raw: string): string {
  let text = raw.trim();
  let prev = '';
  while (text !== prev) {
    prev = text;
    for (const re of PAIRED_CONTEXT_BLOCK_RES) {
      text = text.replace(re, ' ');
    }
    text = text
      .replace(LEADING_MBOT_CONTEXT_RE, ' ')
      .replace(USER_REQUEST_TAG_RE, ' ')
      .trim();
  }
  text = text.replace(UNCLOSED_LEADING_BLOCK_RE, '').trim();
  return text.replace(/\s+/g, ' ').trim();
}

export function truncateGraphemes(text: string, maxGraphemes = DEFAULT_MAX_GRAPHEMES): string {
  const limit = Math.max(1, Math.floor(maxGraphemes));
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (seg) => seg.segment);
  if (graphemes.length <= limit) return text;
  if (limit === 1) return '…';
  return `${graphemes.slice(0, limit - 1).join('').trimEnd()}…`;
}

export function sanitizeImportedSessionTitle(
  rawTitle: string | null | undefined,
  fallbackId: string,
  maxGraphemes = DEFAULT_MAX_GRAPHEMES,
): string {
  const safeFallback = fallbackId.trim() || 'untitled';
  if (!rawTitle || !rawTitle.trim()) return safeFallback;
  const cleaned = stripContextWrappers(rawTitle);
  if (!cleaned) return safeFallback;
  return truncateGraphemes(cleaned, maxGraphemes);
}
