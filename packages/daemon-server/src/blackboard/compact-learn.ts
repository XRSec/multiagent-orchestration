/**
 * Purpose: Group Blackboard compact + learn pipeline folding oldest 20 entries at HIGH_WATERMARK = 36.
 * Context: Distills oldest E-seq entries into S/U/W/G digests, archives folded rows, and increments lease_epoch.
 * Exports/Usage: Export BLACKBOARD_HIGH_WATERMARK, BLACKBOARD_FOLD_COUNT, BLACKBOARD_KEEP_COUNT, compactAndLearn.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./group-blackboard-store.ts.
 */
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
  readonly conversationId: string;
  readonly store: GroupBlackboardStore;
  readonly force?: boolean;
  readonly distiller?: CompactLearnDistillerFn;
}

export interface CompactAndLearnResult {
  readonly compacted: boolean;
  readonly unarchivedCount: number;
  readonly foldedCount: number;
  readonly keptCount: number;
  readonly archivedEntryIds: readonly string[];
  readonly patches: readonly DigestPatch[];
  readonly newLeaseEpoch: number;
}

function heuristicCompactDistill(ctx: CompactLearnDistillContext): DigestPatch[] {
  const patches: DigestPatch[] = [];
  const allFiles = new Set<string>();
  const actors = new Set<string>();
  const preferenceNotes: string[] = [];

  for (const entry of ctx.entriesToFold) {
    actors.add(entry.actorId);
    for (const file of entry.touchedFiles) {
      if (file) allFiles.add(file);
    }
    if (/(?:prefer|always|never|偏好|要求|约定)/i.test(entry.summary)) {
      preferenceNotes.push(entry.summary.replace(/\s*\[raw:\d+b\]\s*\[files:[^\]]*\]$/, '').trim());
    }
  }

  const firstSeq = ctx.entriesToFold[0]?.entrySeq ?? 0;
  const lastSeq = ctx.entriesToFold[ctx.entriesToFold.length - 1]?.entrySeq ?? 0;
  const fileList = Array.from(allFiles).slice(0, 8).join(', ') || 'none';
  const stateContent = `Folded E-${firstSeq}..E-${lastSeq} (${ctx.entriesToFold.length} turns by ${Array.from(actors).join(',')}); files=[${fileList}]`;

  const existingState = ctx.activeDigests.find((d) => d.scopeType === 'group' && d.keyId.startsWith('S-'));
  if (existingState) {
    patches.push({
      op: 'SUPERSEDE',
      scopeType: 'group',
      targetKeyId: existingState.keyId,
      content: stateContent,
    });
  } else {
    patches.push({ op: 'ADD', scopeType: 'group', prefix: 'S', content: stateContent });
  }

  if (preferenceNotes.length > 0) {
    patches.push({
      op: 'ADD',
      scopeType: 'group',
      prefix: 'U',
      content: preferenceNotes.slice(0, 3).join(' | ').slice(0, 240),
    });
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
    newLeaseEpoch: currentEpoch,
  };
}

export async function compactAndLearn(input: CompactAndLearnInput): Promise<CompactAndLearnResult> {
  const unarchived = input.store.listEntries(input.conversationId, { archived: false, order: 'asc' });
  const currentEpoch = input.store.getGroupLeaseEpoch(input.conversationId);
  if (!input.force && unarchived.length < BLACKBOARD_HIGH_WATERMARK) {
    return noOpCompactResult(unarchived.length, currentEpoch);
  }

  const foldCount = Math.min(BLACKBOARD_FOLD_COUNT, unarchived.length);
  const entriesToFold = unarchived.slice(0, foldCount);
  if (entriesToFold.length === 0) {
    return noOpCompactResult(0, currentEpoch);
  }

  const activeDigests = input.store.listDigests({
    conversationId: input.conversationId,
    status: 'active',
    includeGlobal: true,
    includeWorkspace: true,
  });
  const patches = input.distiller
    ? await input.distiller({ conversationId: input.conversationId, entriesToFold, activeDigests })
    : heuristicCompactDistill({ conversationId: input.conversationId, entriesToFold, activeDigests });

  if (patches.length > 0) {
    input.store.applyDigestPatches(input.conversationId, patches);
  }
  const archivedEntryIds = entriesToFold.map((e) => e.id);
  input.store.archiveEntries(input.conversationId, archivedEntryIds);
  const newLeaseEpoch = input.store.incrementGroupLeaseEpoch(input.conversationId);

  return {
    compacted: true,
    unarchivedCount: unarchived.length - entriesToFold.length,
    foldedCount: entriesToFold.length,
    keptCount: unarchived.length - entriesToFold.length,
    archivedEntryIds,
    patches,
    newLeaseEpoch,
  };
}
