/**
 * Purpose: Active turn state and micro-trajectory accumulator shared by online turns and broker reattach.
 * Context: Collects thinking_delta, tool_call, tool_call_update, and timing to persist message.meta.trajectory.
 * Exports/Usage: Export TurnTrajectoryAccumulator, ActiveTurnTracker, and reconstructActiveTurnFromEvents.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../imports/types.ts.
 */
import type {
  NormalizedToolCall,
  NormalizedTurnEvent,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '@multiagent/agent-bridge/contracts';
import type { MessageTrajectoryMeta } from '../imports/types.ts';
import { appendEventToSegments, type TurnTrajectorySegment } from './turn-segments.ts';

export interface TurnCompletionResult {
  replyText: string;
  suppressedNoReply: boolean;
}

export interface TurnWaiter {
  resolve: (result: TurnCompletionResult) => void;
  reject: (error: Error) => void;
}

export interface ActiveTurnTracker {
  token: symbol;
  turnId?: string;
  textBuffer: string;
  trajectory: TurnTrajectoryAccumulator;
  handoffIds: string[];
  waiters: TurnWaiter[];
}

const MAX_SUBAGENT_MERGE_DEPTH = 16;

function pickDefined<T>(preferred: T | undefined, fallback: T | undefined): T | undefined {
  return preferred !== undefined ? preferred : fallback;
}

function mergeChildToolCall(
  existing: SubagentChildToolCall | undefined,
  incoming: SubagentChildToolCall,
  depth: number,
): SubagentChildToolCall {
  if (!existing) {
    const subagent = mergeSubagentTrajectory(undefined, incoming.subagent, depth);
    return {
      ...incoming,
      arguments: { ...incoming.arguments },
      ...(subagent ? { subagent } : {}),
    };
  }
  const mergedArgs =
    Object.keys(incoming.arguments).length > 0 ? { ...existing.arguments, ...incoming.arguments } : { ...existing.arguments };
  const output = pickDefined(incoming.output, existing.output);
  const summary = pickDefined(incoming.summary, existing.summary);
  const serverName = pickDefined(incoming.serverName, existing.serverName);
  const subagent = mergeSubagentTrajectory(existing.subagent, incoming.subagent, depth);
  return {
    toolCallId: incoming.toolCallId,
    canonicalName: incoming.canonicalName || existing.canonicalName,
    kind: incoming.kind ?? existing.kind,
    ...(serverName !== undefined ? { serverName } : {}),
    toolName: incoming.toolName || existing.toolName,
    arguments: mergedArgs,
    status: incoming.status,
    ...(summary !== undefined ? { summary } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

function mergeChildToolCalls(
  existing: readonly SubagentChildToolCall[] | undefined,
  incoming: readonly SubagentChildToolCall[] | undefined,
  depth: number,
): SubagentChildToolCall[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  const merged = new Map<string, SubagentChildToolCall>();
  for (const call of existing ?? []) {
    merged.set(call.toolCallId, mergeChildToolCall(undefined, call, depth + 1));
  }
  for (const call of incoming ?? []) {
    merged.set(call.toolCallId, mergeChildToolCall(merged.get(call.toolCallId), call, depth + 1));
  }
  return [...merged.values()];
}

export function mergeSubagentTrajectory(
  existing?: SubagentTrajectory,
  incoming?: SubagentTrajectory,
  depth = 0,
): SubagentTrajectory | undefined {
  if (!existing && !incoming) return undefined;
  if (depth >= MAX_SUBAGENT_MERGE_DEPTH) return incoming ?? existing;
  const base = existing ?? {};
  const next = incoming ?? {};
  const toolCalls = mergeChildToolCalls(base.toolCalls, next.toolCalls, depth);
  const fields: Array<[keyof SubagentTrajectory, unknown]> = [
    ['agentId', pickDefined(next.agentId, base.agentId)],
    ['subagentType', pickDefined(next.subagentType, base.subagentType)],
    ['description', pickDefined(next.description, base.description)],
    ['prompt', pickDefined(next.prompt, base.prompt)],
    ['model', pickDefined(next.model, base.model)],
    ['harness', pickDefined(next.harness, base.harness)],
    ['depth', pickDefined(next.depth, base.depth)],
    ['parentToolCallId', pickDefined(next.parentToolCallId, base.parentToolCallId)],
    ['startedAt', pickDefined(base.startedAt, next.startedAt)],
    ['completedAt', pickDefined(next.completedAt, base.completedAt)],
    ['durationMs', pickDefined(next.durationMs, base.durationMs)],
    ['thinking', pickDefined(next.thinking, base.thinking)],
    ['textBuffer', pickDefined(next.textBuffer, base.textBuffer)],
    ['finalOutput', pickDefined(next.finalOutput, base.finalOutput)],
    ['status', pickDefined(next.status, base.status)],
    ['toolCalls', toolCalls],
  ];
  const out: Record<string, unknown> = {};
  for (const [key, val] of fields) {
    if (val !== undefined) out[key] = val;
  }
  return out as SubagentTrajectory;
}

function mergeToolCall(existing: NormalizedToolCall | undefined, incoming: NormalizedToolCall): NormalizedToolCall {
  if (!existing) {
    const mergedSubagent = mergeSubagentTrajectory(undefined, incoming.subagent);
    return {
      ...incoming,
      arguments: { ...incoming.arguments },
      ...(mergedSubagent ? { subagent: mergedSubagent } : {}),
    };
  }
  const mergedSubagent = mergeSubagentTrajectory(existing.subagent, incoming.subagent);
  const summary = pickDefined(incoming.summary, existing.summary);
  return {
    toolCallId: incoming.toolCallId,
    canonicalName: incoming.canonicalName || existing.canonicalName,
    kind: incoming.kind ?? existing.kind,
    ...(incoming.serverName !== undefined
      ? { serverName: incoming.serverName }
      : existing.serverName !== undefined
        ? { serverName: existing.serverName }
        : {}),
    toolName: incoming.toolName || existing.toolName,
    arguments: Object.keys(incoming.arguments).length > 0 ? { ...existing.arguments, ...incoming.arguments } : existing.arguments,
    status: incoming.status,
    ...(summary !== undefined ? { summary } : {}),
    ...(incoming.output !== undefined
      ? { output: incoming.output }
      : existing.output !== undefined
        ? { output: existing.output }
        : {}),
    ...(mergedSubagent ? { subagent: mergedSubagent } : {}),
  };
}

export class TurnTrajectoryAccumulator {
  #startedAt?: string;
  #thinking = '';
  readonly #toolCalls = new Map<string, NormalizedToolCall>();
  #segments: TurnTrajectorySegment[] = [];

  applyEvent(event: NormalizedTurnEvent): void {
    if (event.kind === 'turn_started') {
      if (!this.#startedAt) this.#startedAt = event.timestamp;
      return;
    }
    if (event.kind === 'thinking_delta') {
      if (this.#thinking.length > 0 || event.delta.trim().length > 0) this.#thinking += event.delta;
      this.#segments = appendEventToSegments(this.#segments, event);
      return;
    }
    if (event.kind === 'text_delta') {
      this.#segments = appendEventToSegments(this.#segments, event);
      return;
    }
    if (event.kind === 'tool_call' || event.kind === 'tool_call_update') {
      const merged = mergeToolCall(this.#toolCalls.get(event.call.toolCallId), event.call);
      this.#toolCalls.set(event.call.toolCallId, merged);
      this.#segments = appendEventToSegments(this.#segments, event);
    }
  }

  buildMeta(completedAt: string): { trajectory: MessageTrajectoryMeta } {
    const startMs = this.#startedAt ? Date.parse(this.#startedAt) : Number.NaN;
    const endMs = Date.parse(completedAt);
    const durationMs =
      Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : undefined;
    const trajectory: MessageTrajectoryMeta = {
      ...(this.#thinking.trim().length > 0 ? { thinking: this.#thinking } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(this.#startedAt ? { startedAt: this.#startedAt } : {}),
      completedAt,
      toolCalls: [...this.#toolCalls.values()],
      ...(this.#segments.length > 0 ? { segments: [...this.#segments] } : {}),
    };
    return { trajectory };
  }

  snapshot(): { thinking: string; startedAt?: string; toolCalls: NormalizedToolCall[]; segments: TurnTrajectorySegment[] } {
    return {
      thinking: this.#thinking,
      ...(this.#startedAt ? { startedAt: this.#startedAt } : {}),
      toolCalls: [...this.#toolCalls.values()],
      segments: [...this.#segments],
    };
  }
}

export function createActiveTurnTracker(init?: {
  turnId?: string;
  handoffIds?: readonly string[];
  waiters?: readonly TurnWaiter[];
}): ActiveTurnTracker {
  return {
    token: Symbol('turn'),
    turnId: init?.turnId,
    textBuffer: '',
    trajectory: new TurnTrajectoryAccumulator(),
    handoffIds: init?.handoffIds ? [...init.handoffIds] : [],
    waiters: init?.waiters ? [...init.waiters] : [],
  };
}

export interface ActiveTurnSnapshot {
  daemonSessionId: string;
  turnId: string;
  partnerId: string;
  conversationId: string;
  threadId: string | null;
  status: 'running';
  textBuffer: string;
  thinkingBuffer: string;
  toolCalls: Record<string, NormalizedToolCall>;
  toolCallOrder: string[];
  segments?: TurnTrajectorySegment[];
  startedAt: string;
  updatedAt: string;
  snapshotSeq?: number;
}

export type ActivePartnerTurnSnapshot = ActiveTurnSnapshot;

export function withActiveTurnSnapshotSeq(
  turns: readonly ActiveTurnSnapshot[],
  snapshotSeq: number,
): ActiveTurnSnapshot[] {
  return turns.map((turn) => (turn.snapshotSeq === snapshotSeq ? turn : { ...turn, snapshotSeq }));
}

export function buildActiveTurnSnapshots(
  sessions: Iterable<{
    conversationId: string;
    threadId: string | null;
    partnerId: string;
    handle: { sessionId: string };
    activeTurn: ActiveTurnTracker | null;
  }>,
  conversationId?: string,
  snapshotSeq?: number,
): ActiveTurnSnapshot[] {
  const now = new Date().toISOString();
  const result: ActiveTurnSnapshot[] = [];
  for (const pooled of sessions) {
    if (!pooled.activeTurn) continue;
    if (conversationId && pooled.conversationId !== conversationId) continue;
    const snap = pooled.activeTurn.trajectory.snapshot();
    const toolCalls: Record<string, NormalizedToolCall> = {};
    const toolCallOrder: string[] = [];
    for (const call of snap.toolCalls) {
      toolCalls[call.toolCallId] = call;
      toolCallOrder.push(call.toolCallId);
    }
    result.push({
      daemonSessionId: pooled.handle.sessionId,
      turnId: pooled.activeTurn.turnId ?? 'active',
      partnerId: pooled.partnerId,
      conversationId: pooled.conversationId,
      threadId: pooled.threadId,
      status: 'running',
      textBuffer: pooled.activeTurn.textBuffer,
      thinkingBuffer: snap.thinking,
      toolCalls,
      toolCallOrder,
      ...(snap.segments.length > 0 ? { segments: snap.segments } : {}),
      startedAt: snap.startedAt ?? now,
      updatedAt: now,
      ...(snapshotSeq !== undefined ? { snapshotSeq } : {}),
    });
  }
  return result;
}

export function reconstructActiveTurnFromEvents(
  events: readonly NormalizedTurnEvent[],
  maxSeq: number,
): ActiveTurnTracker | null {
  const persistedEvents = events.filter((ev) => ev.seq <= maxSeq).sort((a, b) => a.seq - b.seq);
  if (persistedEvents.length === 0) return null;

  let tracker: ActiveTurnTracker | null = null;
  for (const event of persistedEvents) {
    if (event.kind === 'turn_started') {
      tracker = createActiveTurnTracker({ turnId: event.turnId });
      tracker.trajectory.applyEvent(event);
      continue;
    }
    if (!tracker) tracker = createActiveTurnTracker({ turnId: event.turnId });
    if (event.kind === 'text_delta') {
      tracker.textBuffer += event.delta;
      tracker.trajectory.applyEvent(event);
    } else if (event.kind === 'turn_completed' || event.kind === 'turn_error') {
      tracker = null;
    } else {
      tracker.trajectory.applyEvent(event);
    }
  }
  return tracker;
}
