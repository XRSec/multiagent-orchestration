/**
 * Purpose: 3-Layer Sandwich Handoff Packet builder and prompt formatter for 250K / manual session epoch rollovers.
 * Context: Hydrates Epoch N+1 Turn 0 with L1 verbatim G/S/U pins, L1.5 active affairs/workflow, L2 milestones, and L3 tail turns.
 * Exports/Usage: Export EpochHandoffTurn, EpochHandoffPacket, BuildEpochHandoffInput, buildEpochHandoffPacket, formatEpochHandoffPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./affair-handoff-helper.ts, ./companion-distiller.ts, and ./types.ts.
 */
import { buildL15HandoffLines, formatL15HandoffSection } from './affair-handoff-helper.ts';
import { EPOCH_TAIL_VERBATIM_TURNS } from './companion-distiller.ts';
import type { BlackboardDigestRecord, BlackboardEntryRecord } from './types.ts';
import type { GroupAffairsSnapshot, GroupWorkflowSnapshot } from './workflow-types.ts';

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
  readonly l3TailVerbatimTurns: readonly EpochHandoffTurn[];
}

export interface BuildEpochHandoffInput {
  readonly epochNo: number;
  readonly generatedAt?: string;
  readonly digests?: readonly BlackboardDigestRecord[];
  readonly l1VerbatimPins?: readonly string[];
  readonly l15ActiveAffairs?: readonly string[];
  readonly l15ActiveWorkflow?: string | null;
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
    return input.l2Milestones.map((line) => line.trim()).filter(Boolean);
  }
  if (!input.entries) return [];
  return [...input.entries]
    .sort((a, b) => a.entrySeq - b.entrySeq)
    .map(formatMilestoneEntry);
}

function buildL3TailTurns(input: BuildEpochHandoffInput): readonly EpochHandoffTurn[] {
  const turns = input.recentTurns ?? [];
  const limit = Math.max(1, input.tailTurnsLimit ?? EPOCH_TAIL_VERBATIM_TURNS);
  return turns.length <= limit ? [...turns] : turns.slice(turns.length - limit);
}

export function buildEpochHandoffPacket(input: BuildEpochHandoffInput): EpochHandoffPacket {
  const l15 = resolveL15Data(input);
  return {
    version: 1,
    epochNo: input.epochNo,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    l1VerbatimPins: buildL1Pins(input),
    l15ActiveAffairs: l15.l15ActiveAffairs,
    l15ActiveWorkflow: l15.l15ActiveWorkflow,
    l2Milestones: buildL2Milestones(input),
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
    '## L3 Tail Verbatim Window',
    ...formatTurnsBlock(packet.l3TailVerbatimTurns),
    '</epoch_handoff>',
  );
  return lines.join('\n');
}
