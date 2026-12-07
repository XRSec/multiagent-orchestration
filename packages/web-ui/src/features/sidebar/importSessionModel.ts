/**
 * Purpose: Pure DOM-free helpers for formatting and filtering scanned external session import candidates.
 * Context: Consumed by ImportSessionModal.tsx and directly unit-tested under Node >= 22.18 type stripping.
 * Exports/Usage: Export formatImportSourceBadge, extractCwdBasename, formatStepCountLabel, filterImportCandidates.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import type { ImportCandidateSummary, ImportSourceInput } from '../../types/index.ts';

export type ImportSourceFilter = ImportSourceInput | 'all';

export interface ImportSourceBadgeSpec {
  readonly label: string;
  readonly tone: 'accent' | 'info' | 'thinking';
}

const SOURCE_BADGE_MAP: Record<ImportSourceInput, ImportSourceBadgeSpec> = {
  antigravity: { label: 'Antigravity', tone: 'accent' },
  'antigravity-cli': { label: 'Antigravity', tone: 'accent' },
  claude: { label: 'Claude', tone: 'thinking' },
  'claude-code': { label: 'Claude', tone: 'thinking' },
};

export function formatImportSourceBadge(source: ImportSourceInput): ImportSourceBadgeSpec {
  return SOURCE_BADGE_MAP[source];
}

function normalizeFilterBucket(source: ImportSourceInput): 'antigravity' | 'claude' {
  return source === 'claude' || source === 'claude-code' ? 'claude' : 'antigravity';
}

export function extractCwdBasename(cwd: string): string {
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '.';
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) || '/' : normalized;
}

export function formatStepCountLabel(stepCount: number): string {
  const safe = Number.isFinite(stepCount) && stepCount >= 0 ? Math.floor(stepCount) : 0;
  return safe === 1 ? '1 step' : `${safe} steps`;
}

export function filterImportCandidates(
  candidates: readonly ImportCandidateSummary[],
  query: string,
  sourceFilter: ImportSourceFilter = 'all',
): ImportCandidateSummary[] {
  const needle = query.trim().toLowerCase();
  return candidates.filter((item) => {
    if (sourceFilter !== 'all' && normalizeFilterBucket(item.source) !== normalizeFilterBucket(sourceFilter)) {
      return false;
    }
    if (!needle) return true;
    const haystack = [
      item.title,
      item.cwd,
      item.detectedAgent ?? 'default',
      item.model ?? '',
      item.source,
      item.externalId,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}
