/**
 * Purpose: 3-Layer Sandwich Handoff Packet builder and prompt formatter for adaptive and manual session epoch rollovers.
 * Context: Hydrates Epoch N+1 Turn 0 with L1 verbatim G/S/U pins, L1.5 active affairs/workflow, L2 milestones, and L3 tail turns.
 * Exports/Usage: Export EPOCH_HANDOFF_MAX_L2_MILESTONES, EPOCH_HANDOFF_MAX_L3_TURN_CHARS, EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS, EpochHandoffTurn, EpochHandoffPacket, BuildEpochHandoffInput, buildEpochHandoffPacket, formatEpochHandoffPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./affair-handoff-helper.ts, ./companion-distiller.ts, and ./types.ts.
 */
import { buildL15HandoffLines, formatL15HandoffSection } from './affair-handoff-helper.ts';
import { EPOCH_TAIL_VERBATIM_TURNS } from './companion-distiller.ts';
import type { BlackboardDigestRecord, BlackboardEntryRecord } from './types.ts';
import type { GroupAffairsSnapshot, GroupWorkflowSnapshot } from './workflow-types.ts';

export const EPOCH_HANDOFF_MAX_L1_STAGE_PINS = 8;
export const EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS = 6_500;
export const EPOCH_HANDOFF_MAX_MANAGED_RUNS = 5;
export const EPOCH_HANDOFF_MAX_L2_MILESTONES = 20;
export const EPOCH_HANDOFF_MAX_L3_TURN_CHARS = 2_400;
export const EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS = 12_000;
const L3_TRUNCATION_MARKER = '\n[...truncated; use tools.board_raw({ entrySeq }) or raw_message_id for full text...]\n';

export interface EpochHandoffMeta {
  readonly reason?: string;
  readonly fromHarness?: string;
  readonly toHarness?: string;
}

export interface EpochHandoffTurn {
  readonly role: string;
  readonly actor: string;
  readonly content: string;
  readonly rawMessageId: string;
}

export interface EpochHandoffPacket {
  readonly version: 1;
  readonly epochNo: number;
  readonly generatedAt: string;
  readonly handoffMeta?: EpochHandoffMeta;
  readonly l1VerbatimPins: readonly string[];
  readonly l1OmittedCount?: number;
  readonly l15ActiveAffairs?: readonly string[];
  readonly l15ActiveWorkflow?: string | null;
  readonly activeManagedRuns?: readonly string[];
  readonly l2Milestones: readonly string[];
  readonly recentTouchedFiles?: readonly string[];
  readonly l3TailVerbatimTurns: readonly EpochHandoffTurn[];
}

export interface BuildEpochHandoffInput {
  readonly epochNo: number;
  readonly generatedAt?: string;
  readonly nowMs?: number;
  readonly staleAffairAfterMs?: number;
  readonly handoffMeta?: EpochHandoffMeta;
  readonly digests?: readonly BlackboardDigestRecord[];
  readonly l1VerbatimPins?: readonly string[];
  readonly l15ActiveAffairs?: readonly string[];
  readonly l15ActiveWorkflow?: string | null;
  readonly activeManagedRuns?: readonly string[];
  readonly threadId?: string | null;
  readonly fileEntries?: readonly BlackboardEntryRecord[];
  readonly entries?: readonly BlackboardEntryRecord[];
  readonly l2Milestones?: readonly string[];
  readonly recentTurns?: readonly EpochHandoffTurn[];
  readonly tailTurnsLimit?: number;
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly workflow?: GroupWorkflowSnapshot | null;
}

const STAGE_DIGEST_PREFIX_RE = /^S-/i;

function fitPermanentPins(permanent: readonly string[], maxChars: number): { kept: string[]; usedChars: number } {
  const kept: string[] = [];
  let usedChars = 0;
  for (const pin of permanent) {
    if (usedChars + pin.length <= maxChars) {
      kept.push(pin);
      usedChars += pin.length;
      continue;
    }
    const remaining = maxChars - usedChars;
    if (remaining > 32) {
      kept.push(`${pin.slice(0, remaining - 3)}...`);
      usedChars = maxChars;
    }
    break;
  }
  return { kept, usedChars };
}

function fitRecentStagePins(
  stages: readonly string[],
  remainingChars: number,
): { kept: string[]; omitted: number } {
  const recent = stages.slice(-EPOCH_HANDOFF_MAX_L1_STAGE_PINS);
  let omitted = Math.max(0, stages.length - recent.length);
  const selectedRev: string[] = [];
  let used = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const pin = recent[i]!;
    if (used + pin.length <= remainingChars) {
      selectedRev.push(pin);
      used += pin.length;
    } else {
      omitted += 1;
    }
  }
  return { kept: selectedRev.reverse(), omitted };
}

function splitDigestsByTier(digests: readonly BlackboardDigestRecord[]): { permanent: string[]; stages: string[] } {
  const permanent: string[] = [];
  const stageRecords: BlackboardDigestRecord[] = [];
  for (const digest of digests) {
    if (digest.status !== 'active') continue;
    if (STAGE_DIGEST_PREFIX_RE.test(digest.keyId.trim())) stageRecords.push(digest);
    else permanent.push(`${digest.keyId}: ${digest.content}`);
  }
  stageRecords.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.keyId.localeCompare(b.keyId));
  return { permanent, stages: stageRecords.map((d) => `${d.keyId}: ${d.content}`) };
}

function buildL1PinsWithBudget(input: BuildEpochHandoffInput): { pins: readonly string[]; omittedCount: number } {
  let permanent: string[] = [];
  let stages: string[] = [];
  if (input.l1VerbatimPins) {
    for (const raw of input.l1VerbatimPins) {
      const pin = raw.trim();
      if (!pin) continue;
      if (STAGE_DIGEST_PREFIX_RE.test(pin)) stages.push(pin);
      else permanent.push(pin);
    }
  } else if (input.digests) {
    ({ permanent, stages } = splitDigestsByTier(input.digests));
  } else {
    return { pins: [], omittedCount: 0 };
  }
  const permFit = fitPermanentPins(permanent, EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS);
  const stageFit = fitRecentStagePins(stages, Math.max(0, EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS - permFit.usedChars));
  return { pins: [...permFit.kept, ...stageFit.kept], omittedCount: stageFit.omitted };
}

function resolveL15Data(input: BuildEpochHandoffInput): {
  l15ActiveAffairs: readonly string[];
  l15ActiveWorkflow: string | null;
} {
  const derived = buildL15HandoffLines(input.affairs, input.workflow, {
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    ...(input.staleAffairAfterMs !== undefined ? { staleAfterMs: input.staleAffairAfterMs } : {}),
  });
  const l15ActiveAffairs = input.l15ActiveAffairs
    ? input.l15ActiveAffairs.map((line) => line.trim()).filter(Boolean)
    : derived.l15ActiveAffairs;
  const l15ActiveWorkflow = input.l15ActiveWorkflow !== undefined
    ? (input.l15ActiveWorkflow?.trim() || null)
    : derived.l15ActiveWorkflow;
  return { l15ActiveAffairs, l15ActiveWorkflow };
}

function formatMilestoneEntry(entry: BlackboardEntryRecord): string {
  const hasRawTag = /\[raw:\d+b\]/.test(entry.summary);
  const rawSuffix = hasRawTag ? '' : ` [raw:${Math.max(0, Math.floor(entry.rawBytes))}b]`;
  const idTag = entry.rawMessageId ? ` [raw_id:${entry.rawMessageId}]` : '';
  return `E-${entry.entrySeq} [${entry.actorId}] ${entry.summary}${rawSuffix}${idTag}`;
}

function buildL2Milestones(input: BuildEpochHandoffInput): readonly string[] {
  if (input.l2Milestones) {
    return input.l2Milestones.map((line) => line.trim()).filter(Boolean).slice(-EPOCH_HANDOFF_MAX_L2_MILESTONES);
  }
  if (!input.entries) return [];
  return [...input.entries]
    .sort((a, b) => a.entrySeq - b.entrySeq)
    .slice(-EPOCH_HANDOFF_MAX_L2_MILESTONES)
    .map(formatMilestoneEntry);
}

function truncateL3TurnContent(content: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (content.length <= maxChars) return content;
  if (maxChars <= L3_TRUNCATION_MARKER.length + 2) {
    return content.slice(0, maxChars);
  }
  const budget = maxChars - L3_TRUNCATION_MARKER.length;
  const headChars = Math.floor(budget / 2);
  const tailChars = budget - headChars;
  return `${content.slice(0, headChars)}${L3_TRUNCATION_MARKER}${tailChars > 0 ? content.slice(content.length - tailChars) : ''}`;
}

function resolveTotalTurnCharCap(lengths: readonly number[], maxTotalChars: number): number {
  let lo = 0;
  let hi = EPOCH_HANDOFF_MAX_L3_TURN_CHARS;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sum = lengths.reduce((acc, len) => acc + Math.min(len, mid), 0);
    if (sum <= maxTotalChars) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function buildL3TailTurns(input: BuildEpochHandoffInput): readonly EpochHandoffTurn[] {
  const turns = input.recentTurns ?? [];
  const limit = Math.max(1, input.tailTurnsLimit ?? EPOCH_TAIL_VERBATIM_TURNS);
  const tail = turns.length <= limit ? turns : turns.slice(turns.length - limit);
  const cappedLengths = tail.map((turn) => Math.min(turn.content.length, EPOCH_HANDOFF_MAX_L3_TURN_CHARS));
  const totalChars = cappedLengths.reduce((acc, len) => acc + len, 0);
  const perTurnCap = totalChars <= EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS
    ? EPOCH_HANDOFF_MAX_L3_TURN_CHARS
    : resolveTotalTurnCharCap(cappedLengths, EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS);
  return tail.map((turn) => ({
    ...turn,
    content: truncateL3TurnContent(turn.content, perTurnCap),
  }));
}

function validFile(file: string): boolean {
  return file.length > 0 && !/[\r\n]/.test(file);
}

function recentFiles(input: BuildEpochHandoffInput): string[] {
  const files = new Set<string>();
  const entries = [...(input.fileEntries ?? input.entries ?? [])].sort((a, b) => b.entrySeq - a.entrySeq);
  for (const entry of entries) {
    if ((entry.threadId ?? null) !== (input.threadId?.trim() || null)) continue;
    for (const path of entry.touchedFiles) {
      const file = path.trim();
      if (validFile(file)) files.add(file);
      if (files.size === 8) return [...files];
    }
  }
  return [...files];
}

function sanitizeHandoffMeta(meta?: EpochHandoffMeta): EpochHandoffMeta | undefined {
  if (!meta) return undefined;
  const reason = meta.reason?.trim() || undefined;
  const fromHarness = meta.fromHarness?.trim() || undefined;
  const toHarness = meta.toHarness?.trim() || undefined;
  if (!reason && !fromHarness && !toHarness) return undefined;
  return {
    ...(reason ? { reason } : {}),
    ...(fromHarness ? { fromHarness } : {}),
    ...(toHarness ? { toHarness } : {}),
  };
}

function sanitizeActiveManagedRuns(runs?: readonly string[]): string[] {
  if (!runs?.length) return [];
  return runs.map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, EPOCH_HANDOFF_MAX_MANAGED_RUNS);
}

export function buildEpochHandoffPacket(input: BuildEpochHandoffInput): EpochHandoffPacket {
  const l1 = buildL1PinsWithBudget(input);
  const l15 = resolveL15Data(input);
  const recentTouchedFiles = recentFiles(input);
  const handoffMeta = sanitizeHandoffMeta(input.handoffMeta);
  const activeManagedRuns = sanitizeActiveManagedRuns(input.activeManagedRuns);
  return {
    version: 1,
    epochNo: input.epochNo,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(handoffMeta ? { handoffMeta } : {}),
    l1VerbatimPins: l1.pins,
    ...(l1.omittedCount > 0 ? { l1OmittedCount: l1.omittedCount } : {}),
    l15ActiveAffairs: l15.l15ActiveAffairs,
    l15ActiveWorkflow: l15.l15ActiveWorkflow,
    ...(activeManagedRuns.length > 0 ? { activeManagedRuns } : {}),
    l2Milestones: buildL2Milestones(input),
    ...(recentTouchedFiles.length ? { recentTouchedFiles } : {}),
    l3TailVerbatimTurns: buildL3TailTurns(input),
  };
}

function formatTurnsBlock(turns: readonly EpochHandoffTurn[]): string[] {
  if (turns.length === 0) return ['(none)'];
  const out: string[] = [];
  for (const turn of turns) {
    out.push(
      `<turn role="${turn.role}" actor="${turn.actor}" raw_message_id="${turn.rawMessageId}">`,
      turn.content,
      '</turn>',
    );
  }
  return out;
}

function formatHandoffHeaderTag(packet: EpochHandoffPacket): string {
  const attrs = [
    `version="${packet.version}"`,
    `epoch_no="${packet.epochNo}"`,
    `generated_at="${packet.generatedAt}"`,
  ];
  if (packet.handoffMeta?.reason) attrs.push(`reason="${packet.handoffMeta.reason}"`);
  if (packet.handoffMeta?.fromHarness) attrs.push(`from_harness="${packet.handoffMeta.fromHarness}"`);
  if (packet.handoffMeta?.toHarness) attrs.push(`to_harness="${packet.handoffMeta.toHarness}"`);
  return `<epoch_handoff ${attrs.join(' ')}>`;
}

export function formatEpochHandoffPrompt(packet: EpochHandoffPacket): string {
  const l1Lines = packet.l1VerbatimPins.length === 0
    ? ['- (none)']
    : packet.l1VerbatimPins.map((pin) => `- ${pin}`);
  if (packet.l1OmittedCount && packet.l1OmittedCount > 0) {
    l1Lines.push(`- (...${packet.l1OmittedCount} older S-* digests omitted; query via tools.board_search)`);
  }
  const lines: string[] = [
    formatHandoffHeaderTag(packet),
    '## L1 Verbatim Pin (G/S/U Contracts & Constraints)',
    ...l1Lines,
  ];

  const l15Section = formatL15HandoffSection(packet.l15ActiveAffairs, packet.l15ActiveWorkflow);
  if (l15Section) lines.push('', l15Section);

  if (packet.activeManagedRuns?.length) {
    lines.push('', '## Active/Recent Managed Workers', ...packet.activeManagedRuns.map((run) => `- ${run}`));
  }

  lines.push(
    '',
    '## L2 Distilled Milestones (E-<seq>)',
    ...(packet.l2Milestones.length === 0 ? ['- (none)'] : packet.l2Milestones.map((m) => `- ${m}`)),
    '',
    ...(packet.recentTouchedFiles?.length ? ['## Recent Touched Files', ...packet.recentTouchedFiles.map((file) => `- ${file}`), ''] : []),
    '## L3 Tail Verbatim Window',
    ...formatTurnsBlock(packet.l3TailVerbatimTurns),
    '</epoch_handoff>',
  );
  return lines.join('\n');
}
