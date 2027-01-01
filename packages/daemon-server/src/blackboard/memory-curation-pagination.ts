/**
 * Purpose: Non-destructive cursor pagination, 1200-char capping, and UTF-8 byte-budget assembly for memory-curator delta reads.
 * Context: Deduplicates active memories on offset > 0 and guarantees an 8 KB evidence byte floor on offset === 0.
 * Exports/Usage: Export pagination constants, capEvidenceItem, BuildDeltaPageInput, BuildDeltaPageResult, and buildDeltaPage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and @multiagent/agent-bridge.
 */
import type { CurationMemoryBudgetSummary, CurationReadDeltaResult } from '@multiagent/agent-bridge';

export const DEFAULT_DELTA_LIMIT = 100;
export const DEFAULT_DELTA_MAX_BYTES = 24_000;
export const MIN_DELTA_MAX_BYTES = 4_000;
export const MAX_DELTA_MAX_BYTES = 40_000;
export const MIN_EVIDENCE_BYTE_FLOOR = 8_000;
export const MAX_EVIDENCE_ITEM_CHARS = 1_200;

const TRUNCATION_SUFFIX = '... [TRUNCATED]';

export interface BuildDeltaPageInput {
  readonly allEvidence: readonly Record<string, unknown>[];
  readonly memories?: unknown;
  readonly budget: CurationMemoryBudgetSummary;
  readonly snapshotBound: string;
  readonly lastEvidenceId: string;
  readonly start: number;
  readonly limit: number;
  readonly maxBytes: number;
  readonly includeMemories?: boolean;
  readonly hasBacklog: boolean;
  readonly remainingCount: number;
}

export type BuildDeltaPageResult = CurationReadDeltaResult;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function safeSliceEnd(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length));
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

function truncateToMaxChars(text: string, maxChars: number): { value: string; truncated: boolean } {
  if (text.length <= maxChars) return { value: text, truncated: false };
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return { value: TRUNCATION_SUFFIX.slice(0, Math.max(0, maxChars)), truncated: true };
  }
  const end = safeSliceEnd(text, maxChars - TRUNCATION_SUFFIX.length);
  return { value: `${text.slice(0, end)}${TRUNCATION_SUFFIX}`, truncated: true };
}

export function capEvidenceItem(row: Record<string, unknown>): { item: Record<string, unknown>; truncated: boolean } {
  let truncated = false;
  let next: Record<string, unknown> | undefined;
  for (const field of ['content', 'detail'] as const) {
    const val = row[field];
    if (typeof val === 'string' && val.length > MAX_EVIDENCE_ITEM_CHARS) {
      const capped = truncateToMaxChars(val, MAX_EVIDENCE_ITEM_CHARS);
      next ??= { ...row };
      next[field] = capped.value;
      truncated = truncated || capped.truncated;
    }
  }
  return { item: next ?? row, truncated };
}

function shrinkFieldToFit(
  baseItem: Record<string, unknown>,
  field: 'content' | 'detail',
  rawText: string,
  budgetBytes: number,
): Record<string, unknown> {
  const maxPrefixChars = Math.min(rawText.length, MAX_EVIDENCE_ITEM_CHARS);
  let lo = 0;
  let hi = maxPrefixChars;
  let best: Record<string, unknown> = { ...baseItem, [field]: TRUNCATION_SUFFIX };
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const end = safeSliceEnd(rawText, mid);
    const candidateText = end === 0 ? TRUNCATION_SUFFIX : `${rawText.slice(0, end)}${TRUNCATION_SUFFIX}`;
    const candidate = { ...baseItem, [field]: candidateText };
    if (jsonBytes(candidate) <= budgetBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function fitFirstItemToBudget(
  row: Record<string, unknown>,
  budgetBytes: number,
): { item: Record<string, unknown>; truncated: boolean } {
  const capped = capEvidenceItem(row);
  if (jsonBytes(capped.item) <= budgetBytes) return capped;
  let current = { ...capped.item };
  for (const field of ['detail', 'content'] as const) {
    if (jsonBytes(current) <= budgetBytes) break;
    const raw = row[field];
    if (typeof raw === 'string' && raw.length > 0) {
      current = shrinkFieldToFit(current, field, raw, budgetBytes);
    }
  }
  return { item: current, truncated: true };
}

function computeEvidenceBudget(
  maxBytes: number,
  envelopeBytes: number,
  memories: unknown,
  shouldIncludeMemories: boolean,
): number {
  if (!shouldIncludeMemories) {
    return Math.max(512, maxBytes - envelopeBytes);
  }
  const memoriesBytes = jsonBytes({ memories }) - 2;
  const baseBytes = envelopeBytes + memoriesBytes;
  const remaining = Math.max(256, maxBytes - baseBytes);
  const hardRemaining = Math.max(0, MAX_DELTA_MAX_BYTES - baseBytes);
  const floor = maxBytes >= MIN_EVIDENCE_BYTE_FLOOR ? Math.min(MIN_EVIDENCE_BYTE_FLOOR, hardRemaining) : 0;
  return Math.min(Math.max(floor, remaining), hardRemaining);
}

export function buildDeltaPage(input: BuildDeltaPageInput): BuildDeltaPageResult {
  const {
    allEvidence,
    memories,
    budget,
    snapshotBound,
    lastEvidenceId,
    start,
    limit,
    maxBytes,
    includeMemories,
    hasBacklog,
    remainingCount,
  } = input;
  const total = allEvidence.length;
  const shouldIncludeMemories = includeMemories === true || (start === 0 && includeMemories !== false);

  if (start >= total) {
    return {
      evidence: [],
      ...(shouldIncludeMemories ? { memories } : {}),
      budget,
      snapshotBound,
      lastEvidenceId,
      offset: start,
      nextOffset: start,
      total,
      hasMore: false,
      hasBacklog,
      remainingCount,
      truncatedCount: 0,
    };
  }

  const envelopeBytes = jsonBytes({
    evidence: [],
    budget,
    snapshotBound,
    lastEvidenceId,
    offset: start,
    nextOffset: total,
    total,
    hasMore: true,
    hasBacklog,
    remainingCount,
    truncatedCount: total,
  });
  const evidenceBudget = computeEvidenceBudget(maxBytes, envelopeBytes, memories, shouldIncludeMemories);
  const endLimit = Math.min(total, start + limit);
  const evidence: Record<string, unknown>[] = [];
  let usedBytes = 0;
  let truncatedCount = 0;

  for (let i = start; i < endLimit; i += 1) {
    const row = allEvidence[i]!;
    const capped = capEvidenceItem(row);
    const itemBytes = jsonBytes(capped.item) + (evidence.length > 0 ? 1 : 0);
    if (usedBytes + itemBytes <= evidenceBudget) {
      evidence.push(capped.item);
      usedBytes += itemBytes;
      if (capped.truncated) truncatedCount += 1;
      continue;
    }
    if (evidence.length > 0) break;
    const fitted = fitFirstItemToBudget(row, evidenceBudget);
    evidence.push(fitted.item);
    if (fitted.truncated) truncatedCount += 1;
    break;
  }

  const nextOffset = start + evidence.length;
  return {
    evidence,
    ...(shouldIncludeMemories ? { memories } : {}),
    budget,
    snapshotBound,
    lastEvidenceId,
    offset: start,
    nextOffset,
    total,
    hasMore: nextOffset < total,
    hasBacklog,
    remainingCount,
    truncatedCount,
  };
}
