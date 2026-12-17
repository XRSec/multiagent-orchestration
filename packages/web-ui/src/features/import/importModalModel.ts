/**
 * Purpose: Pure DOM-free model helpers for consolidated 2-source SessionImportModal ('all' | 'antigravity' | 'claude') and variant badges.
 * Context: Converges top-level filter pills to 全部 / Antigravity / Claude while surfacing Antigravity client variant tags (CLI/IDE/预览版/Gemini App).
 * Exports/Usage: Import source filter pills, search filter, project grouping, short ID, and time/step/variant formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  ConversationRecord,
  ImportSessionCandidate,
  ImportSourceCategory,
} from '../../types/index.ts';

export type ImportModalSourceFilter = 'all' | 'antigravity' | 'claude';

export interface ImportSourcePillSpec {
  readonly id: ImportModalSourceFilter;
  readonly label: string;
  readonly count: number;
}

export interface ImportProjectGroup {
  readonly groupKey: string;
  readonly groupName: string;
  readonly displayPath: string;
  readonly latestUpdatedAt: string;
  readonly candidates: ImportSessionCandidate[];
  readonly unimportedKeys: string[];
}

export interface SourceMicroTagSpec {
  readonly label: string;
  readonly tone: 'accent' | 'info' | 'thinking' | 'neutral';
  readonly variantLabel?: string;
}

export function computeImportSourcePills(
  candidates: readonly ImportSessionCandidate[],
): ImportSourcePillSpec[] {
  let antigravityCount = 0;
  let claudeCount = 0;

  for (const item of candidates) {
    if (item.sourceCategory === 'antigravity') antigravityCount += 1;
    else if (item.sourceCategory === 'claude') claudeCount += 1;
  }

  return [
    { id: 'all', label: i18n.t('partners:import.sourceAll'), count: candidates.length },
    { id: 'antigravity', label: 'Antigravity', count: antigravityCount },
    { id: 'claude', label: 'Claude', count: claudeCount },
  ];
}

export function filterModalCandidates(
  candidates: readonly ImportSessionCandidate[],
  sourceFilter: ImportModalSourceFilter,
  query: string,
): ImportSessionCandidate[] {
  const needle = query.trim().toLowerCase();
  return candidates.filter((item) => {
    if (sourceFilter !== 'all' && item.sourceCategory !== sourceFilter) return false;
    if (!needle) return true;
    const haystack = [
      item.title,
      item.externalId,
      item.cwd,
      item.displayPath,
      item.detectedAgent ?? 'default agent',
      item.model ?? '',
      item.sourceLabel,
      item.variantLabel ?? '',
      item.appDataDir ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

function appendCandidateToProjectGroup(
  map: Map<string, ImportProjectGroup>,
  item: ImportSessionCandidate,
  isImported: boolean,
): void {
  const key = item.displayPath || item.groupKey || '~';
  const existing = map.get(key);
  if (!existing) {
    map.set(key, {
      groupKey: key,
      groupName: item.groupName || key,
      displayPath: item.displayPath || '~',
      latestUpdatedAt: item.updatedAt,
      candidates: [item],
      unimportedKeys: isImported ? [] : [item.key],
    });
    return;
  }
  existing.candidates.push(item);
  if (!isImported) existing.unimportedKeys.push(item.key);
  if (Date.parse(item.updatedAt) > Date.parse(existing.latestUpdatedAt)) {
    (existing as { latestUpdatedAt: string }).latestUpdatedAt = item.updatedAt;
  }
}

export function groupCandidatesByProject(
  candidates: readonly ImportSessionCandidate[],
  justImportedByKey: Readonly<Record<string, string>> = {},
): ImportProjectGroup[] {
  const map = new Map<string, ImportProjectGroup>();
  for (const item of candidates) {
    const isImported = item.alreadyImported || Boolean(justImportedByKey[item.key]);
    appendCandidateToProjectGroup(map, item, isImported);
  }
  return Array.from(map.values()).sort(
    (a, b) => Date.parse(b.latestUpdatedAt) - Date.parse(a.latestUpdatedAt),
  );
}

export function formatShortExternalId(externalId: string): string {
  const cleaned = externalId.trim();
  if (!cleaned) return '—';
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

export function formatCandidateStepsZh(stepCount: number): string {
  const safe = Number.isFinite(stepCount) && stepCount >= 0 ? Math.floor(stepCount) : 0;
  return i18n.t('partners:import.stepsCount', { count: safe });
}

export function formatSourceMicroTag(
  category: ImportSourceCategory,
  variantLabel?: string,
): SourceMicroTagSpec {
  const cleanVariant = variantLabel?.trim() || undefined;
  switch (category) {
    case 'antigravity': {
      const dedup = cleanVariant && cleanVariant.toLowerCase() !== 'antigravity' ? cleanVariant : undefined;
      return { label: 'Antigravity', tone: 'accent', ...(dedup ? { variantLabel: dedup } : {}) };
    }
    case 'claude': {
      const dedup = cleanVariant && cleanVariant.toLowerCase() !== 'claude' ? cleanVariant : undefined;
      return { label: 'Claude', tone: 'thinking', ...(dedup ? { variantLabel: dedup } : {}) };
    }
    default:
      return { label: 'EXT', tone: 'neutral' };
  }
}

export function formatImportTimestamp(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}/${day}`;
}

function extractConversationExternalId(conv: ConversationRecord): string {
  if (conv.trashedAt) return '';
  const meta = conv.meta;
  if (!meta || typeof meta !== 'object') return '';
  const importedFrom = meta.importedFrom as Record<string, unknown> | undefined;
  if (typeof importedFrom?.externalId === 'string') return importedFrom.externalId.trim().toLowerCase();
  return typeof meta.externalId === 'string' ? meta.externalId.trim().toLowerCase() : '';
}

export function resolveCandidateConversationId(
  candidate: ImportSessionCandidate,
  conversations: readonly ConversationRecord[],
  justImportedByKey: Readonly<Record<string, string>>,
): string | null {
  const direct = justImportedByKey[candidate.key] ?? candidate.importedConversationId;
  if (direct) return direct;

  const targetExt = candidate.externalId.trim().toLowerCase();
  if (!targetExt) return null;

  for (const conv of conversations) {
    if (extractConversationExternalId(conv) === targetExt) return conv.id;
  }
  return null;
}
