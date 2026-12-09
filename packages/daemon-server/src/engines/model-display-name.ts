/**
 * Purpose: Pure model display-name formatting, free-tier detection, and 3-tier display name resolution.
 * Context: Used by Claude/AGY catalog builders and discovery parsers while preserving raw model.id byte-for-byte.
 * Exports/Usage: Export ParsedModelDisplayInfo, isFreeTierModelId, formatModelDisplayName, resolveModelDisplayInfo, extractModelPayloadList, pickDefinedString.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zero external dependencies.
 */

export interface ParsedModelDisplayInfo {
  readonly displayName: string;
  readonly isFree: boolean;
  readonly isAutoFormatted: boolean;
}

const FREE_SUFFIX_PATTERN = /[-_:]free$/i;
const DISPLAY_FREE_SUFFIX_PATTERN = /(?:\s*\(free\)|[-_:\s]free)$/i;

const LOWERCASE_TOKENS = new Set<string>(['o1', 'o3', 'o4']);

const BRAND_TOKEN_MAP = new Map<string, string>([
  ['deepseek', 'DeepSeek'],
  ['mimo', 'MiMo'],
  ['hunyuan', 'Hunyuan'],
  ['qwen', 'Qwen'],
  ['glm', 'GLM'],
  ['gpt', 'GPT'],
  ['claude', 'Claude'],
  ['gemini', 'Gemini'],
  ['kimi', 'Kimi'],
  ['minimax', 'MiniMax'],
  ['grok', 'Grok'],
  ['llama', 'Llama'],
  ['mistral', 'Mistral'],
  ['doubao', 'Doubao'],
  ['step', 'Step'],
]);

const PREFIX_VERSION_RULES: ReadonlyArray<readonly [RegExp, (ver: string) => string]> = [
  [/^hy(\d+(?:\.\d+)?)$/, (ver) => `Hunyuan ${ver}`],
  [/^qwen(\d+(?:\.\d+)?)$/, (ver) => `Qwen ${ver}`],
  [/^v(\d+(?:\.\d+)?)$/, (ver) => `V${ver}`],
  [/^r(\d+)$/, (ver) => `R${ver}`],
];

function formatToken(token: string): string {
  const lower = token.toLowerCase();
  if (LOWERCASE_TOKENS.has(lower)) return lower;
  const brand = BRAND_TOKEN_MAP.get(lower);
  if (brand) return brand;
  for (const [pattern, format] of PREFIX_VERSION_RULES) {
    const match = pattern.exec(lower);
    if (match?.[1]) return format(match[1]);
  }
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

export function isFreeTierModelId(rawId: string): boolean {
  return FREE_SUFFIX_PATTERN.test(rawId.trim());
}

export function formatModelDisplayName(rawId: string): ParsedModelDisplayInfo {
  const trimmed = rawId.trim();
  const isFree = isFreeTierModelId(trimmed);
  if (!trimmed) return { displayName: '', isFree: false, isAutoFormatted: true };
  let base = isFree ? trimmed.replace(FREE_SUFFIX_PATTERN, '') : trimmed;
  const slashIdx = base.lastIndexOf('/');
  if (slashIdx >= 0) base = base.slice(slashIdx + 1);
  const tokens = base.split(/[-_]+/).filter(Boolean);
  const formatted = tokens.map(formatToken).join(' ');
  return {
    displayName: formatted || trimmed,
    isFree,
    isAutoFormatted: true,
  };
}

export function resolveModelDisplayInfo(input: {
  readonly id: string;
  readonly displayName?: string | null;
  readonly nameExplicit?: boolean;
}): ParsedModelDisplayInfo {
  const trimmedId = input.id.trim();
  const isFree = isFreeTierModelId(trimmedId);
  const trimmedDisplay = input.displayName?.trim() ?? '';
  if (input.nameExplicit === true && trimmedDisplay) {
    return { displayName: trimmedDisplay, isFree, isAutoFormatted: false };
  }
  if (trimmedDisplay && trimmedDisplay.toLowerCase() !== trimmedId.toLowerCase()) {
    const stripped = isFree ? trimmedDisplay.replace(DISPLAY_FREE_SUFFIX_PATTERN, '').trim() : trimmedDisplay;
    if (stripped.length > 0) {
      return { displayName: stripped, isFree, isAutoFormatted: false };
    }
  }
  return formatModelDisplayName(input.id);
}

export function extractModelPayloadList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as { data?: unknown; models?: unknown };
  const candidate = record.data ?? record.models;
  return Array.isArray(candidate) ? candidate : [];
}

export function pickDefinedString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (val == null) continue;
    return typeof val === 'string' ? val.trim() : '';
  }
  return '';
}
