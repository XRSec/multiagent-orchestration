/**
 * Purpose: Pure model display-name beautifier, 3-tier priority resolver, and explicit-name-preserving list helpers.
 * Context: Mirrors Option B provider model display formatting for Custom/AGY provider panes and UnifiedModelSelector.
 * Exports/Usage: Export isFreeTierModelId, formatModelDisplayName, resolveModelDisplayInfo, and list mutation helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import type { ClaudeProviderModelEntry } from '../../types/index.ts';

export interface ParsedModelDisplayInfo {
  readonly displayName: string;
  readonly isFree: boolean;
  readonly isAutoFormatted: boolean;
}

const BRAND_TOKEN_MAP: Readonly<Record<string, string>> = {
  deepseek: 'DeepSeek',
  mimo: 'MiMo',
  hunyuan: 'Hunyuan',
  qwen: 'Qwen',
  glm: 'GLM',
  gpt: 'GPT',
  claude: 'Claude',
  gemini: 'Gemini',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  grok: 'Grok',
  llama: 'Llama',
  mistral: 'Mistral',
  doubao: 'Doubao',
  step: 'Step',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
};

const PATTERN_TOKEN_RULES: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [/^hy(\d+(?:\.\d+)?)$/i, (m) => `Hunyuan ${m[1]}`],
  [/^qwen(\d+(?:\.\d+)?)$/i, (m) => `Qwen ${m[1]}`],
  [/^v(\d+(?:\.\d+)?)$/i, (m) => `V${m[1]}`],
  [/^r(\d+)$/i, (m) => `R${m[1]}`],
];

const FREE_SUFFIX_ID_RE = /[-_:]free$/i;
const FREE_SUFFIX_DISPLAY_RE = /(?:\s*\(free\)|(?:\s*[-_:]\s*|\s+)free)$/i;

function formatModelToken(token: string): string {
  const lower = token.toLowerCase();
  const brand = BRAND_TOKEN_MAP[lower];
  if (brand) return brand;
  for (const [pattern, formatter] of PATTERN_TOKEN_RULES) {
    const match = pattern.exec(token);
    if (match) return formatter(match);
  }
  if (/^[a-z]+$/i.test(token)) {
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }
  return token;
}

export function isFreeTierModelId(rawId: string): boolean {
  return FREE_SUFFIX_ID_RE.test(rawId.trim());
}

export function formatModelDisplayName(rawId: string): ParsedModelDisplayInfo {
  const trimmed = rawId.trim();
  const isFree = isFreeTierModelId(trimmed);
  if (!trimmed) {
    return { displayName: '', isFree: false, isAutoFormatted: true };
  }
  const withoutFree = isFree ? trimmed.replace(FREE_SUFFIX_ID_RE, '') : trimmed;
  const slashIdx = withoutFree.lastIndexOf('/');
  const bare = (slashIdx >= 0 ? withoutFree.slice(slashIdx + 1) : withoutFree) || withoutFree;
  const normalizedBare = bare.replace(/^(claude-(?:opus|sonnet|haiku)-)(\d+)-(\d+)(?=$|[-_:])/i, '$1$2.$3');
  const formatted = normalizedBare.split(/[-_]+/).filter(Boolean).map(formatModelToken).join(' ');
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
  const rawId = input.id.trim();
  const isFree = isFreeTierModelId(rawId);
  const trimmedName = input.displayName?.trim() ?? '';
  if (input.nameExplicit === true && trimmedName.length > 0) {
    return { displayName: trimmedName, isFree, isAutoFormatted: false };
  }
  if (trimmedName.length > 0 && trimmedName.toLowerCase() !== rawId.toLowerCase()) {
    const cleaned = isFree ? trimmedName.replace(FREE_SUFFIX_DISPLAY_RE, '').trim() : trimmedName;
    if (cleaned.length > 0) {
      return { displayName: cleaned, isFree, isAutoFormatted: false };
    }
  }
  return formatModelDisplayName(input.id);
}

export type ProviderModelSource = 'discovered' | 'manual' | 'slot' | 'canonical';

const CANONICAL_MODEL_SOURCES = new Set<ProviderModelSource>(['discovered', 'manual', 'slot', 'canonical']);

export function normalizeProviderModelSource(source?: string): ProviderModelSource | undefined {
  const trimmed = source?.trim();
  if (!trimmed) return undefined;
  return CANONICAL_MODEL_SOURCES.has(trimmed as ProviderModelSource)
    ? (trimmed as ProviderModelSource)
    : 'discovered';
}

export interface FetchedModelCandidate {
  readonly id: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly source?: string;
}

function resolveMergedModelEntry(
  item: FetchedModelCandidate,
  prev: ClaudeProviderModelEntry | undefined,
): ClaudeProviderModelEntry {
  const cleanId = item.id.trim();
  const keepExplicit = prev?.nameExplicit === true && Boolean(prev.displayName?.trim());
  const displayName = keepExplicit
    ? (prev?.displayName?.trim() ?? cleanId)
    : resolveModelDisplayInfo({ id: cleanId, displayName: item.displayName || prev?.displayName }).displayName;
  return {
    id: cleanId,
    displayName,
    ...(keepExplicit ? { nameExplicit: true } : {}),
    enabled: prev ? prev.enabled : (item.enabled ?? true),
    source: normalizeProviderModelSource(item.source) ?? normalizeProviderModelSource(prev?.source) ?? 'discovered',
  };
}

export function mergeFetchedModelsPreservingExplicitName(
  existing: readonly ClaudeProviderModelEntry[],
  fetched: readonly FetchedModelCandidate[],
): ClaudeProviderModelEntry[] {
  const existingById = new Map<string, ClaudeProviderModelEntry>();
  for (const item of existing) {
    const cleanId = item.id.trim();
    if (cleanId) existingById.set(cleanId, item);
  }
  const seen = new Set<string>();
  const merged: ClaudeProviderModelEntry[] = [];
  for (const item of fetched) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    merged.push(resolveMergedModelEntry(item, existingById.get(cleanId)));
  }
  for (const item of existing) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    const source = normalizeProviderModelSource(item.source);
    merged.push(source ? { ...item, source } : item);
  }
  return merged;
}

export function addManualModelWithDisplayName(
  existing: readonly ClaudeProviderModelEntry[],
  rawId: string,
  customDisplayName?: string,
): ClaudeProviderModelEntry[] {
  const cleanId = rawId.trim();
  if (!cleanId) return [...existing];
  if (existing.some((m) => m.id === cleanId)) {
    return existing.map((m) => (m.id === cleanId ? { ...m, enabled: true } : m));
  }
  const customName = customDisplayName?.trim() ?? '';
  const entry: ClaudeProviderModelEntry = customName
    ? { id: cleanId, displayName: customName, nameExplicit: true, enabled: true, source: 'manual' }
    : { id: cleanId, displayName: formatModelDisplayName(cleanId).displayName, enabled: true, source: 'manual' };
  return [...existing, entry];
}

export function renameProviderModel(
  existing: readonly ClaudeProviderModelEntry[],
  modelId: string,
  nextDisplayName: string,
): ClaudeProviderModelEntry[] {
  const trimmed = nextDisplayName.trim();
  return existing.map((m) => {
    if (m.id !== modelId) return m;
    if (trimmed.length > 0) {
      return { ...m, displayName: trimmed, nameExplicit: true };
    }
    const { nameExplicit: _cleared, ...rest } = m;
    return { ...rest, displayName: formatModelDisplayName(m.id).displayName };
  });
}

function serializeProviderModelEntry(
  item: ClaudeProviderModelEntry,
  cleanId: string,
): ClaudeProviderModelEntry {
  const displayName = item.displayName?.trim();
  const source = normalizeProviderModelSource(item.source);
  return {
    id: cleanId,
    ...(displayName ? { displayName } : {}),
    ...(item.nameExplicit === true ? { nameExplicit: true } : {}),
    enabled: Boolean(item.enabled),
    ...(source ? { source } : {}),
  };
}

export function serializeProviderModels(
  entries: readonly ClaudeProviderModelEntry[],
): ClaudeProviderModelEntry[] {
  const seen = new Set<string>();
  const models: ClaudeProviderModelEntry[] = [];
  for (const item of entries) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    models.push(serializeProviderModelEntry(item, cleanId));
  }
  return models;
}
