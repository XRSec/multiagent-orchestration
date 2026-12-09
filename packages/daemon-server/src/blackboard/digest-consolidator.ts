/**
 * Purpose: Distilled fold summarization and active group state digest consolidation for GroupBlackboardStore.
 * Context: Eliminates mechanical Folded E-.. noise and caps active S-* group digests at MAX_ACTIVE_GROUP_STATE_DIGESTS.
 * Exports/Usage: Export MAX_ACTIVE_GROUP_STATE_DIGESTS, isMechanicalFoldedDigest, buildDistilledFoldSummary, buildGroupDigestConsolidationPatches.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./types.ts.
 */
import type { BlackboardDigestRecord, BlackboardEntryRecord, DigestPatch } from './types.ts';

export const MAX_ACTIVE_GROUP_STATE_DIGESTS = 5;

const MAX_CONSOLIDATED_CHARS = 320;
const MECHANICAL_FOLD_PREFIX_RE = /^Folded E-\d+(?:\.\.E-\d+)?(?:\b|$)/i;
const MECHANICAL_FILES_NONE_RE = /\bfiles=\[none\]/i;
const TRAILING_ENTRY_TAGS_RE = /\s*\[raw:\d+b\]\s*(?:\[files:[^\]]*\])?$/i;
const BOILERPLATE_RE = /^(?:-|none|n\/a|\(empty\))$/i;
const CONSOLIDATED_PREFIX_RE = /^Consolidated state \([^)]+\):\s*/i;

export function isMechanicalFoldedDigest(content: string): boolean {
  const trimmed = content.trim();
  return MECHANICAL_FOLD_PREFIX_RE.test(trimmed) || MECHANICAL_FILES_NONE_RE.test(trimmed);
}

function cleanEntryHighlight(rawSummary: string): string | null {
  const cleaned = rawSummary.replace(TRAILING_ENTRY_TAGS_RE, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || BOILERPLATE_RE.test(cleaned) || isMechanicalFoldedDigest(cleaned)) return null;
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
}

function collectUniqueFileBasenames(files: readonly string[], limit = 6): string[] {
  const seen = new Set<string>();
  for (const file of files) {
    const base = file.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
    if (!base || base.toLowerCase() === 'none') continue;
    seen.add(base);
    if (seen.size >= limit) break;
  }
  return Array.from(seen);
}

function formatSeqRange(entries: readonly BlackboardEntryRecord[]): string {
  const firstSeq = entries[0]?.entrySeq ?? 0;
  const lastSeq = entries[entries.length - 1]?.entrySeq ?? 0;
  return firstSeq === lastSeq ? `E-${firstSeq}` : `E-${firstSeq}..E-${lastSeq}`;
}

export function buildDistilledFoldSummary(
  entriesToFold: readonly BlackboardEntryRecord[],
  files: readonly string[],
): string | null {
  if (entriesToFold.length === 0) return null;
  const highlights = new Set<string>();
  for (const entry of entriesToFold) {
    const cleaned = cleanEntryHighlight(entry.summary);
    if (cleaned) highlights.add(cleaned);
    if (highlights.size >= 4) break;
  }
  const fileNames = collectUniqueFileBasenames(files, 6);
  if (highlights.size === 0 && fileNames.length === 0) return null;

  const parts: string[] = [];
  if (highlights.size > 0) parts.push(Array.from(highlights).join('; '));
  if (fileNames.length > 0) parts.push(`[files: ${fileNames.join(', ')}]`);
  return `${formatSeqRange(entriesToFold)} milestone: ${parts.join(' ')}`.slice(0, MAX_CONSOLIDATED_CHARS);
}

function sortGroupStatesOldestFirst(digests: readonly BlackboardDigestRecord[]): BlackboardDigestRecord[] {
  return digests
    .filter((d) => d.scopeType === 'group' && d.status === 'active' && d.keyId.startsWith('S-'))
    .sort((a, b) => {
      const numA = Number(a.keyId.match(/^S-(\d+)$/)?.[1] ?? Number.MAX_SAFE_INTEGER);
      const numB = Number(b.keyId.match(/^S-(\d+)$/)?.[1] ?? Number.MAX_SAFE_INTEGER);
      if (numA !== numB) return numA - numB;
      return a.updatedAt.localeCompare(b.updatedAt) || a.keyId.localeCompare(b.keyId);
    });
}

function extractMechanicalSignal(content: string): string | null {
  const filesMatch = content.match(/files=\[([^\]]+)\]/i);
  if (!filesMatch) return null;
  const fileNames = collectUniqueFileBasenames(filesMatch[1]!.split(','), 6);
  if (fileNames.length === 0) return null;
  const seqMatch = content.match(/E-\d+(?:\.\.E-\d+)?/i);
  const fileTag = `[files: ${fileNames.join(', ')}]`;
  return seqMatch ? `${seqMatch[0]} ${fileTag}` : fileTag;
}

function synthesizeConsolidatedBaseline(digests: readonly BlackboardDigestRecord[]): string {
  const snippets = new Set<string>();
  for (const d of digests) {
    const stripped = d.content.replace(CONSOLIDATED_PREFIX_RE, '').replace(/\s+/g, ' ').trim();
    if (!stripped) continue;
    snippets.add(stripped.length > 84 ? `${stripped.slice(0, 81)}...` : stripped);
  }
  const first = digests[0]!.keyId;
  const last = digests[digests.length - 1]!.keyId;
  const rangeLabel = first === last ? first : `${first}..${last}`;
  return `Consolidated state (${rangeLabel}): ${Array.from(snippets).join('; ')}`.slice(0, MAX_CONSOLIDATED_CHARS);
}

function buildMechanicalCleanupPatches(
  mechanical: readonly BlackboardDigestRecord[],
  hasMeaningful: boolean,
): DigestPatch[] {
  if (hasMeaningful) {
    return mechanical.map((d) => ({ op: 'REVOKE', scopeType: 'group', targetKeyId: d.keyId }));
  }
  const patches: DigestPatch[] = [];
  const withSignal: Array<{ digest: BlackboardDigestRecord; signal: string }> = [];
  for (const d of mechanical) {
    const signal = extractMechanicalSignal(d.content);
    if (signal) withSignal.push({ digest: d, signal });
    else patches.push({ op: 'REVOKE', scopeType: 'group', targetKeyId: d.keyId });
  }
  if (withSignal.length > 0) {
    const mergedSignals = Array.from(new Set(withSignal.map((item) => item.signal))).join('; ');
    const consolidated = `Consolidated milestone: ${mergedSignals}`.slice(0, MAX_CONSOLIDATED_CHARS);
    patches.push({ op: 'SUPERSEDE', scopeType: 'group', targetKeyId: withSignal[0]!.digest.keyId, content: consolidated });
    for (const extra of withSignal.slice(1)) {
      patches.push({ op: 'REVOKE', scopeType: 'group', targetKeyId: extra.digest.keyId });
    }
  }
  return patches;
}

export function buildGroupDigestConsolidationPatches(
  activeGroupDigests: readonly BlackboardDigestRecord[],
  maxActive = MAX_ACTIVE_GROUP_STATE_DIGESTS,
): DigestPatch[] {
  const cap = Math.max(1, Math.floor(maxActive));
  const ordered = sortGroupStatesOldestFirst(activeGroupDigests);
  const mechanical = ordered.filter((d) => isMechanicalFoldedDigest(d.content));
  const meaningful = ordered.filter((d) => !isMechanicalFoldedDigest(d.content));
  const patches: DigestPatch[] = [];

  if (mechanical.length > 0) {
    patches.push(...buildMechanicalCleanupPatches(mechanical, meaningful.length > 0));
  }
  if (meaningful.length > cap) {
    const mergeCount = meaningful.length - cap + 1;
    const toMerge = meaningful.slice(0, mergeCount);
    patches.push({
      op: 'SUPERSEDE',
      scopeType: 'group',
      targetKeyId: toMerge[0]!.keyId,
      content: synthesizeConsolidatedBaseline(toMerge),
    });
    for (const d of toMerge.slice(1)) {
      patches.push({ op: 'REVOKE', scopeType: 'group', targetKeyId: d.keyId });
    }
  }
  return patches;
}
