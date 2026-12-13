/**
 * Purpose: Structured /relay slash-command parser, bounded RelayTransferPacket builder, XML prompt formatter, and RelayHandoffService.
 * Context: Enables seamless 1:1 / group context & companion-memory transfer across partners and conversations (Track T132 / A-30).
 * Exports/Usage: Export ParsedRelayCommand, RelayTurnRecord, RelayTransferPacket, BuildRelayTransferPacketInput, RelayDeliverySinkFn, RelayExecuteInput, RelayExecutionResult, parseRelaySlashCommand, buildRelayTransferPacket, formatRelayInboundPrompt, RelayHandoffService.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:crypto), ./affair-handoff-helper.ts, ./partner-memory-store.ts, ./workspace-scope-helper.ts.
 */
import { randomUUID } from 'node:crypto';
import { buildL15HandoffLines } from './affair-handoff-helper.ts';
import type { PartnerMemoryRecord, PartnerMemoryStore } from './partner-memory-store.ts';
import type { GroupAffairsSnapshot } from './workflow-types.ts';
import { normalizeWorkspaceRoot } from './workspace-scope-helper.ts';

export const RELAY_MAX_USER_NOTE_CHARS = 800;
export const RELAY_MAX_AFFAIRS = 10;
export const RELAY_MAX_AFFAIR_LINE_CHARS = 220;
export const RELAY_MAX_MEMORIES = 12;
export const RELAY_MAX_MEMORY_LINE_CHARS = 220;
export const RELAY_MAX_RECENT_TURNS = 6;
export const RELAY_MAX_TURN_CHARS = 800;
export const RELAY_MAX_TOTAL_TURNS_CHARS = 3_000;

const RELAY_COMMAND_RE = /^\/relay\s+(@[A-Za-z0-9._-]+|conv_[A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/i;

export interface ParsedRelayCommand {
  readonly targetPartnerId?: string;
  readonly targetConversationId?: string;
  readonly note: string;
}

export interface RelayTurnRecord {
  readonly role: string;
  readonly actor: string;
  readonly content: string;
  readonly rawMessageId?: string;
}

export interface RelayTransferPacket {
  readonly version: 1;
  readonly relayId: string;
  readonly createdAt: string;
  readonly sourceConversationId: string;
  readonly sourceTitle: string;
  readonly sourceWorkspaceRoot: string | null;
  readonly targetPartnerId?: string;
  readonly targetConversationId?: string;
  readonly userNote: string;
  readonly carriedAffairs: readonly string[];
  readonly carriedMemories: readonly string[];
  readonly recentTurns: readonly RelayTurnRecord[];
}

export interface BuildRelayTransferPacketInput {
  readonly relayId?: string;
  readonly createdAt?: string;
  readonly sourceConversationId: string;
  readonly sourceTitle: string;
  readonly sourceWorkspaceRoot?: string | null;
  readonly targetPartnerId?: string;
  readonly targetConversationId?: string;
  readonly userNote?: string;
  readonly carriedAffairs?: readonly string[];
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly carriedMemories?: readonly string[];
  readonly memories?: readonly PartnerMemoryRecord[];
  readonly recentTurns?: readonly RelayTurnRecord[];
}

export type RelayDeliverySinkFn<TDelivery = unknown> = (
  packet: RelayTransferPacket,
  inboundPrompt: string,
) => Promise<TDelivery> | TDelivery;

export interface RelayExecuteInput {
  readonly command?: ParsedRelayCommand;
  readonly rawCommandText?: string;
  readonly sourceConversationId: string;
  readonly sourceTitle: string;
  readonly sourceWorkspaceRoot?: string | null;
  readonly sourcePartnerId?: string;
  readonly targetPartnerId?: string;
  readonly targetConversationId?: string;
  readonly userNote?: string;
  readonly carriedAffairs?: readonly string[];
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly carriedMemories?: readonly string[];
  readonly recentTurns?: readonly RelayTurnRecord[];
  readonly memoryLimit?: number;
}

export interface RelayExecutionResult<TDelivery = unknown> {
  readonly packet: RelayTransferPacket;
  readonly inboundPrompt: string;
  readonly delivery: TDelivery;
}

export function parseRelaySlashCommand(rawText: string): ParsedRelayCommand | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const match = trimmed.match(RELAY_COMMAND_RE);
  if (!match) return null;
  const targetToken = match[1];
  const note = (match[2] ?? '').trim();
  if (targetToken.startsWith('@')) {
    const partnerId = targetToken.slice(1).trim();
    return partnerId ? { targetPartnerId: partnerId, note } : null;
  }
  return { targetConversationId: targetToken, note };
}

function truncateText(raw: string, maxChars: number): string {
  const clean = raw.trim();
  if (maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 3)}...`;
}

function boundStringList(
  items: readonly string[],
  maxItems: number,
  maxLineChars: number,
): readonly string[] {
  const deduped = new Set<string>();
  for (const raw of items) {
    const line = truncateText(raw.replace(/\s+/g, ' '), maxLineChars);
    if (line) deduped.add(line);
    if (deduped.size >= maxItems) break;
  }
  return Array.from(deduped);
}

function formatMemoryLine(memory: PartnerMemoryRecord): string {
  return `[${memory.category}/${memory.keySlug}] ${memory.content.replace(/\s+/g, ' ').trim()}`;
}

function buildBoundedTurns(turns: readonly RelayTurnRecord[]): readonly RelayTurnRecord[] {
  const tail = turns.slice(-RELAY_MAX_RECENT_TURNS);
  const bounded: RelayTurnRecord[] = [];
  let remainingChars = RELAY_MAX_TOTAL_TURNS_CHARS;

  for (let i = tail.length - 1; i >= 0; i -= 1) {
    if (remainingChars <= 20) break;
    const turn = tail[i];
    const perTurnCap = Math.min(RELAY_MAX_TURN_CHARS, remainingChars);
    const content = truncateText(turn.content, perTurnCap);
    if (!content) continue;
    remainingChars -= content.length;
    bounded.unshift({
      role: turn.role.trim() || 'user',
      actor: turn.actor.trim() || 'unknown',
      content,
      ...(turn.rawMessageId ? { rawMessageId: turn.rawMessageId } : {}),
    });
  }
  return bounded;
}

export function buildRelayTransferPacket(input: BuildRelayTransferPacketInput): RelayTransferPacket {
  const affairLines = input.carriedAffairs
    ?? (input.affairs ? buildL15HandoffLines(input.affairs).l15ActiveAffairs : []);
  const memoryLines = [
    ...(input.carriedMemories ?? []),
    ...(input.memories ?? []).map(formatMemoryLine),
  ];

  return {
    version: 1,
    relayId: input.relayId?.trim() || `relay_${randomUUID()}`,
    createdAt: input.createdAt ?? new Date().toISOString(),
    sourceConversationId: input.sourceConversationId.trim(),
    sourceTitle: truncateText(input.sourceTitle, 160) || 'Untitled Session',
    sourceWorkspaceRoot: normalizeWorkspaceRoot(input.sourceWorkspaceRoot),
    ...(input.targetPartnerId ? { targetPartnerId: input.targetPartnerId.trim() } : {}),
    ...(input.targetConversationId ? { targetConversationId: input.targetConversationId.trim() } : {}),
    userNote: truncateText(input.userNote ?? '', RELAY_MAX_USER_NOTE_CHARS),
    carriedAffairs: boundStringList(affairLines, RELAY_MAX_AFFAIRS, RELAY_MAX_AFFAIR_LINE_CHARS),
    carriedMemories: boundStringList(memoryLines, RELAY_MAX_MEMORIES, RELAY_MAX_MEMORY_LINE_CHARS),
    recentTurns: buildBoundedTurns(input.recentTurns ?? []),
  };
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatRelayInboundPrompt(packet: RelayTransferPacket): string {
  const lines: string[] = [
    `<relay_handoff version="${packet.version}" relay_id="${escapeXmlAttr(packet.relayId)}" source_conversation_id="${escapeXmlAttr(packet.sourceConversationId)}" source_workspace="${escapeXmlAttr(packet.sourceWorkspaceRoot ?? '*')}" created_at="${escapeXmlAttr(packet.createdAt)}">`,
    `Source Title: ${packet.sourceTitle}`,
  ];
  if (packet.targetPartnerId) lines.push(`Target Partner: @${packet.targetPartnerId}`);
  if (packet.targetConversationId) lines.push(`Target Conversation: ${packet.targetConversationId}`);
  if (packet.userNote) lines.push('', '## Relay Note', packet.userNote);
  if (packet.carriedAffairs.length > 0) {
    lines.push('', '## Carried Affairs', ...packet.carriedAffairs.map((a) => `- ${a}`));
  }
  if (packet.carriedMemories.length > 0) {
    lines.push('', '## Partner Companion Memories', ...packet.carriedMemories.map((m) => `- ${m}`));
  }
  if (packet.recentTurns.length > 0) {
    lines.push('', '## Recent Source Turns');
    for (const turn of packet.recentTurns) {
      const rawAttr = turn.rawMessageId ? ` raw_message_id="${escapeXmlAttr(turn.rawMessageId)}"` : '';
      lines.push(`<turn role="${escapeXmlAttr(turn.role)}" actor="${escapeXmlAttr(turn.actor)}"${rawAttr}>`, turn.content, '</turn>');
    }
  }
  lines.push('</relay_handoff>');
  return lines.join('\n');
}

export class RelayHandoffService {
  readonly memoryStore?: PartnerMemoryStore;

  constructor(options?: { readonly memoryStore?: PartnerMemoryStore }) {
    this.memoryStore = options?.memoryStore;
  }

  async executeRelay<TDelivery = unknown>(
    input: RelayExecuteInput,
    sink: RelayDeliverySinkFn<TDelivery>,
  ): Promise<RelayExecutionResult<TDelivery>> {
    const parsed = input.command ?? (input.rawCommandText ? parseRelaySlashCommand(input.rawCommandText) : null);
    const targetPartnerId = input.targetPartnerId?.trim() || parsed?.targetPartnerId;
    const targetConversationId = input.targetConversationId?.trim() || parsed?.targetConversationId;
    if (!targetPartnerId && !targetConversationId) {
      throw new Error('RelayHandoffService requires a targetPartnerId or targetConversationId');
    }

    const userNote = input.userNote ?? parsed?.note ?? '';
    const memoryPartnerId = targetPartnerId ?? input.sourcePartnerId?.trim();
    const memories = this.memoryStore && memoryPartnerId
      ? this.memoryStore.listActiveMemories({
          partnerId: memoryPartnerId,
          workspaceRoot: input.sourceWorkspaceRoot,
          limit: input.memoryLimit ?? RELAY_MAX_MEMORIES,
        })
      : [];

    const packet = buildRelayTransferPacket({
      sourceConversationId: input.sourceConversationId,
      sourceTitle: input.sourceTitle,
      sourceWorkspaceRoot: input.sourceWorkspaceRoot,
      targetPartnerId,
      targetConversationId,
      userNote,
      carriedAffairs: input.carriedAffairs,
      affairs: input.affairs,
      carriedMemories: input.carriedMemories,
      memories,
      recentTurns: input.recentTurns,
    });
    const inboundPrompt = formatRelayInboundPrompt(packet);
    const delivery = await sink(packet, inboundPrompt);
    return { packet, inboundPrompt, delivery };
  }
}
