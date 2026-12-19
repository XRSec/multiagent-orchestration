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

export const EPOCH_HANDOFF_MAX_L2_MILESTONES = 20;
export const EPOCH_HANDOFF_MAX_L3_TURN_CHARS = 2_400;
export const EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS = 12_000;
const L3_TRUNCATION_MARKER = '\n[...truncated; use tools.board_raw({ entrySeq }) or raw_message_id for full text...]\n';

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
  readonly l1VerbatimPins: readonly string[];
  readonly l15ActiveAffairs?: readonly string[];
  readonly l15ActiveWorkflow?: string | null;
  readonly l2Milestones: readonly string[];
  readonly recentTouchedFiles?: readonly string[];
  readonly l3TailVerbatimTurns: readonly EpochHandoffTurn[];
}

export interface BuildEpochHandoffInput {
  readonly epochNo: number;
  readonly generatedAt?: string;
  readonly digests?: readonly BlackboardDigestRecord[];
  readonly l1VerbatimPins?: readonly string[];
  readonly l15ActiveAffairs?: readonly string[];
  readonly l15ActiveWorkflow?: string | null;
  readonly threadId?: string | null;
  readonly fileEntries?: readonly BlackboardEntryRecord[];
  readonly entries?: readonly BlackboardEntryRecord[];
  readonly l2Milestones?: readonly string[];
  readonly recentTurns?: readonly EpochHandoffTurn[];
  readonly tailTurnsLimit?: number;
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly workflow?: GroupWorkflowSnapshot | null;
}

function buildL1Pins(input: BuildEpochHandoffInput): readonly string[] {
  if (input.l1VerbatimPins) {
    return input.l1VerbatimPins.map((pin) => pin.trim()).filter(Boolean);
  }
  if (!input.digests) return [];
  return input.digests
    .filter((d) => d.status === 'active')
    .map((d) => `${d.keyId}: ${d.content}`);
}

function resolveL15Data(input: BuildEpochHandoffInput): {
  l15ActiveAffairs: readonly string[];
  l15ActiveWorkflow: string | null;
} {
  const derived = buildL15HandoffLines(input.affairs, input.workflow);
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

export function buildEpochHandoffPacket(input: BuildEpochHandoffInput): EpochHandoffPacket {
  const l15 = resolveL15Data(input);
  const recentTouchedFiles = recentFiles(input);
  return {
    version: 1,
    epochNo: input.epochNo,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    l1VerbatimPins: buildL1Pins(input),
    l15ActiveAffairs: l15.l15ActiveAffairs,
    l15ActiveWorkflow: l15.l15ActiveWorkflow,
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

export function formatEpochHandoffPrompt(packet: EpochHandoffPacket): string {
  const lines: string[] = [
    `<epoch_handoff version="${packet.version}" epoch_no="${packet.epochNo}" generated_at="${packet.generatedAt}">`,
    '## L1 Verbatim Pin (G/S/U Contracts & Constraints)',
    ...(packet.l1VerbatimPins.length === 0 ? ['- (none)'] : packet.l1VerbatimPins.map((pin) => `- ${pin}`)),
  ];

  const l15Section = formatL15HandoffSection(packet.l15ActiveAffairs, packet.l15ActiveWorkflow);
  if (l15Section) lines.push('', l15Section);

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
