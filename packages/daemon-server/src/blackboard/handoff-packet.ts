/**
 * Purpose: 3-Layer Sandwich Handoff Packet builder and prompt formatter for 250K / manual session epoch rollovers.
 * Context: Hydrates Epoch N+1 Turn 0 with L1 verbatim G/S/U pins, L2 E-<seq> milestones, and L3 tail verbatim turns.
 * Exports/Usage: Export EpochHandoffTurn, EpochHandoffPacket, BuildEpochHandoffInput, buildEpochHandoffPacket, formatEpochHandoffPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./companion-distiller.ts, and ./types.ts.
 */
import { EPOCH_TAIL_VERBATIM_TURNS } from './companion-distiller.ts';
import type { BlackboardDigestRecord, BlackboardEntryRecord } from './types.ts';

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
  readonly l2Milestones: readonly string[];
  readonly l3TailVerbatimTurns: readonly EpochHandoffTurn[];
}

export interface BuildEpochHandoffInput {
  readonly epochNo: number;
  readonly generatedAt?: string;
  readonly digests?: readonly BlackboardDigestRecord[];
  readonly l1VerbatimPins?: readonly string[];
  readonly entries?: readonly BlackboardEntryRecord[];
  readonly l2Milestones?: readonly string[];
  readonly recentTurns?: readonly EpochHandoffTurn[];
  readonly tailTurnsLimit?: number;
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
  return {
    version: 1,
    epochNo: input.epochNo,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    l1VerbatimPins: buildL1Pins(input),
    l2Milestones: buildL2Milestones(input),
    l3TailVerbatimTurns: buildL3TailTurns(input),
  };
}

export function formatEpochHandoffPrompt(packet: EpochHandoffPacket): string {
  const lines: string[] = [
    `<epoch_handoff version="${packet.version}" epoch_no="${packet.epochNo}" generated_at="${packet.generatedAt}">`,
    '## L1 Verbatim Pin (G/S/U Contracts & Constraints)',
  ];

  if (packet.l1VerbatimPins.length === 0) {
    lines.push('- (none)');
  } else {
    for (const pin of packet.l1VerbatimPins) lines.push(`- ${pin}`);
  }

  lines.push('', '## L2 Distilled Milestones (E-<seq>)');
  if (packet.l2Milestones.length === 0) {
    lines.push('- (none)');
  } else {
    for (const milestone of packet.l2Milestones) lines.push(`- ${milestone}`);
  }

  lines.push('', '## L3 Tail Verbatim Window');
  if (packet.l3TailVerbatimTurns.length === 0) {
    lines.push('(none)');
  } else {
    for (const turn of packet.l3TailVerbatimTurns) {
      lines.push(
        `<turn role="${turn.role}" actor="${turn.actor}" raw_message_id="${turn.rawMessageId}">`,
        turn.content,
        '</turn>',
      );
    }
  }

  lines.push('</epoch_handoff>');
  return lines.join('\n');
}
