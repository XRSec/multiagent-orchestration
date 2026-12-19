/**
 * Purpose: Group Blackboard compact + learn pipeline folding oldest 20 entries at HIGH_WATERMARK = 36.
 * Context: Distills oldest E-seq entries into S/U/W/G digests, archives folded rows, and increments lease_epoch.
 * Exports/Usage: Export BLACKBOARD_HIGH_WATERMARK, BLACKBOARD_FOLD_COUNT, BLACKBOARD_KEEP_COUNT, compactAndLearn.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./group-blackboard-store.ts.
 */
import {
  MAX_ACTIVE_GROUP_STATE_DIGESTS,
  buildDistilledFoldSummary,
  buildGroupDigestConsolidationPatches,
  isMechanicalFoldedDigest,
} from './digest-consolidator.ts';
import type { GroupAffairsStore } from './group-affairs-store.ts';
import type { GroupBlackboardStore } from './group-blackboard-store.ts';
import type { BlackboardDigestRecord, BlackboardEntryRecord, DigestPatch } from './types.ts';

export const BLACKBOARD_HIGH_WATERMARK = 36;
export const BLACKBOARD_FOLD_COUNT = 20;
export const BLACKBOARD_KEEP_COUNT = 16;

export interface CompactLearnDistillContext {
  readonly conversationId: string;
  readonly entriesToFold: readonly BlackboardEntryRecord[];
  readonly activeDigests: readonly BlackboardDigestRecord[];
}

export type CompactLearnDistillerFn = (
  ctx: CompactLearnDistillContext,
) => readonly DigestPatch[] | Promise<readonly DigestPatch[]>;

export interface CompactAndLearnInput {
  readonly threadId?: string | null;
  readonly conversationId: string;
  readonly store: GroupBlackboardStore;
  readonly force?: boolean;
  readonly distiller?: CompactLearnDistillerFn;
  readonly protectedEntrySeqs?: ReadonlySet<number>;
  readonly affairsStore?: GroupAffairsStore;
}

export interface CompactAndLearnResult {
  readonly compacted: boolean;
  readonly unarchivedCount: number;
  readonly foldedCount: number;
  readonly keptCount: number;
  readonly archivedEntryIds: readonly string[];
  readonly patches: readonly DigestPatch[];
  readonly consolidatedCount?: number;
  readonly prunedCursors?: readonly string[];
  readonly newLeaseEpoch: number;
}

function collectFoldFiles(entries: readonly BlackboardEntryRecord[]): string[] {
  const allFiles = new Set<string>();
  for (const entry of entries) {
    for (const file of entry.touchedFiles) {
      if (file) allFiles.add(file);
    }
  }
  return Array.from(allFiles);
}

function hasNewDigestSignal(
  distilled: string,
  files: readonly string[],
  meaningfulStates: readonly BlackboardDigestRecord[],
): boolean {
  if (meaningfulStates.length === 0) return true;
  const combined = meaningfulStates.map((d) => d.content.toLowerCase()).join('\n');
  for (const file of files) {
    const base = file.replace(/\\/g, '/').split('/').pop()?.trim().toLowerCase() ?? '';
    if (base && !combined.includes(base)) return true;
  }
  const colonIdx = distilled.indexOf('milestone:');
  const body = (colonIdx >= 0 ? distilled.slice(colonIdx + 'milestone:'.length) : distilled)
    .replace(/\[files:[^\]]*\]/g, '')
    .trim();
  const segments = body.split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return segments.some((seg) => !combined.includes(seg));
}

function heuristicCompactDistill(ctx: CompactLearnDistillContext): DigestPatch[] {
  const patches: DigestPatch[] = [];
  const files = collectFoldFiles(ctx.entriesToFold);
  const distilled = buildDistilledFoldSummary(ctx.entriesToFold, files);
  const meaningfulStates = ctx.activeDigests.filter(
    (d) => d.scopeType === 'group' && d.status === 'active' && d.keyId.startsWith('S-') && !isMechanicalFoldedDigest(d.content),
  );

  if (distilled && hasNewDigestSignal(distilled, files, meaningfulStates)) {
    patches.push({ op: 'ADD', scopeType: 'group', prefix: 'S', content: distilled });
  }
  return patches;
}

function noOpCompactResult(unarchivedCount: number, currentEpoch: number): CompactAndLearnResult {
  return {
    compacted: false,
    unarchivedCount,
    foldedCount: 0,
    keptCount: unarchivedCount,
    archivedEntryIds: [],
    patches: [],
    consolidatedCount: 0,
    prunedCursors: [],
    newLeaseEpoch: currentEpoch,
  };
}

function collectProtectedSeqs(input: CompactAndLearnInput): Set<number> {
  const protectedSeqs = new Set<number>();
  if (input.protectedEntrySeqs) {
    for (const seq of input.protectedEntrySeqs) protectedSeqs.add(seq);
  }
  if (input.affairsStore) {
    for (const seq of input.affairsStore.getActiveProtectedEntrySeqs(input.conversationId)) {
      protectedSeqs.add(seq);
    }
  }
  return protectedSeqs;
}

async function runDistillerIfNeeded(
  input: CompactAndLearnInput,
  entriesToFold: readonly BlackboardEntryRecord[],
): Promise<readonly DigestPatch[]> {
  if (entriesToFold.length === 0) return [];
  const activeDigests = input.store.listDigests({
    conversationId: input.conversationId,
    status: 'active',
    includeGlobal: true,
    includeWorkspace: true,
  });
  return input.distiller
    ? input.distiller({ conversationId: input.conversationId, entriesToFold, activeDigests })
    : heuristicCompactDistill({ conversationId: input.conversationId, entriesToFold, activeDigests });
}

function selectEntriesToFold(
  input: CompactAndLearnInput,
  unarchived: readonly BlackboardEntryRecord[],
): BlackboardEntryRecord[] | null {
  if (!input.force && unarchived.length < BLACKBOARD_HIGH_WATERMARK) return null;
  const protectedSeqs = collectProtectedSeqs(input);
  const eligible = protectedSeqs.size > 0
    ? unarchived.filter((entry) => !protectedSeqs.has(entry.entrySeq))
    : unarchived;
  if (!input.force && eligible.length < BLACKBOARD_FOLD_COUNT) return null;
  return eligible.slice(0, Math.min(BLACKBOARD_FOLD_COUNT, eligible.length));
}

function consolidateAndPrune(store: GroupBlackboardStore, conversationId: string): {
  consolidationPatches: DigestPatch[];
  prunedCursors: string[];
} {
  const activeGroupDigests = store.listDigests({ scopeType: 'group', conversationId, status: 'active' });
  const consolidationPatches = buildGroupDigestConsolidationPatches(activeGroupDigests, MAX_ACTIVE_GROUP_STATE_DIGESTS);
  if (consolidationPatches.length > 0) {
    store.applyDigestPatches(conversationId, consolidationPatches);
  }
  const prunedCursors = store.pruneOrphanCursors(conversationId);
  return { consolidationPatches, prunedCursors };
}

export async function compactAndLearn(input: CompactAndLearnInput): Promise<CompactAndLearnResult> {
  const threadId = input.threadId?.trim() || null;
  const unarchived = input.store.listEntries(input.conversationId, { threadId, ownOnly: true, archived: false, order: 'asc' });
  const currentEpoch = input.store.getGroupLeaseEpoch(input.conversationId, threadId);
  const entriesToFold = selectEntriesToFold(input, unarchived);
  if (!entriesToFold) {
    return noOpCompactResult(unarchived.length, currentEpoch);
  }

  const initialPatches = threadId ? [] : await runDistillerIfNeeded(input, entriesToFold);
  if (initialPatches.length > 0) {
    input.store.applyDigestPatches(input.conversationId, initialPatches);
  }
  const archivedEntryIds = entriesToFold.map((e) => e.id);
  if (archivedEntryIds.length > 0) {
    input.store.archiveEntries(input.conversationId, archivedEntryIds, threadId);
  }

  const { consolidationPatches, prunedCursors } = threadId
    ? { consolidationPatches: [], prunedCursors: input.store.pruneOrphanCursors(input.conversationId, undefined, threadId) }
    : consolidateAndPrune(input.store, input.conversationId);
  const didMutateBoard = archivedEntryIds.length + initialPatches.length + consolidationPatches.length > 0;
  const newLeaseEpoch = didMutateBoard ? input.store.incrementGroupLeaseEpoch(input.conversationId, threadId) : currentEpoch;

  return {
    compacted: didMutateBoard || prunedCursors.length > 0,
    unarchivedCount: unarchived.length - entriesToFold.length,
    foldedCount: entriesToFold.length,
    keptCount: unarchived.length - entriesToFold.length,
    archivedEntryIds,
    patches: [...initialPatches, ...consolidationPatches],
    consolidatedCount: consolidationPatches.length,
    prunedCursors,
    newLeaseEpoch,
  };
}
