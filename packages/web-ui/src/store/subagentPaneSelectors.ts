/**
 * Purpose: Pure, DOM-free resolvers for cascading subagent columns (Col 3 & Col 4+) across live turns and persisted messages.
 * Context: Walks activeTurnsByScope first for token-by-token streaming updates, then falls back to messagesByScope historical trajectories.
 * Exports/Usage: Export resolveLiveOrPersistedSubagent, childToolCallToNormalized, isNestedSubagentChild, and countNestedSubagents.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts, ./daemonState.ts.
 */
import {
  extractHistoricalTrajectory,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type NormalizedToolCall,
  type SubagentChildToolCall,
  type SubagentPaneEntry,
  type SubagentTrajectory,
} from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';

export interface ResolvedSubagentResult {
  call: NormalizedToolCall | null;
  subagent: SubagentTrajectory | null;
  isLive: boolean;
}

const SUBAGENT_TOOL_NAMES = new Set([
  'invoke_subagent',
  'define_subagent',
  'swarm',
  'send_message',
  'agent',
  'task',
  'browser',
  'browser_subagent',
]);

export function childToolCallToNormalized(child: SubagentChildToolCall): NormalizedToolCall {
  return {
    toolCallId: child.toolCallId,
    canonicalName: child.canonicalName,
    kind: child.kind,
    ...(child.serverName ? { serverName: child.serverName } : {}),
    toolName: child.toolName,
    ...(child.summary ? { summary: child.summary } : {}),
    arguments: child.arguments,
    status: child.status,
    ...(child.output !== undefined ? { output: child.output } : {}),
    ...(child.subagent ? { subagent: child.subagent } : {}),
  };
}

export function isNestedSubagentChild(call: SubagentChildToolCall | NormalizedToolCall): boolean {
  if (call.subagent !== undefined) return true;
  const toolKey = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  return SUBAGENT_TOOL_NAMES.has(toolKey) || SUBAGENT_TOOL_NAMES.has(call.canonicalName.trim().toLowerCase());
}

export function countNestedSubagents(subagent?: SubagentTrajectory | null): number {
  if (!subagent?.toolCalls?.length) return 0;
  let count = 0;
  for (const child of subagent.toolCalls) {
    if (isNestedSubagentChild(child)) count += 1;
  }
  return count;
}

function findRootCallInActiveTurns(
  turnsMap: Record<string, ActivePartnerTurn> | undefined,
  rootToolCallId: string,
  preferredTurnId?: string,
): { call: NormalizedToolCall; isLive: boolean } | null {
  if (!turnsMap) return null;
  const turns = Object.values(turnsMap);
  if (preferredTurnId) {
    const exact = turns.find((t) => t.turnId === preferredTurnId);
    const call = exact?.toolCalls[rootToolCallId];
    if (exact && call) return { call, isLive: exact.status === 'running' };
  }
  for (const turn of turns) {
    const call = turn.toolCalls[rootToolCallId];
    if (call) return { call, isLive: turn.status === 'running' };
  }
  return null;
}

function findRootCallInMessages(
  messages: readonly ChatMessageRecord[] | undefined,
  rootToolCallId: string,
  preferredMessageId?: string,
): NormalizedToolCall | null {
  if (!messages || messages.length === 0) return null;
  if (preferredMessageId) {
    const exactMsg = messages.find((m) => m.id === preferredMessageId);
    const exactTraj = exactMsg ? extractHistoricalTrajectory(exactMsg) : null;
    const hit = exactTraj?.toolCalls.find((c) => c.toolCallId === rootToolCallId);
    if (hit) return hit;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const traj = extractHistoricalTrajectory(messages[i]);
    const hit = traj?.toolCalls.find((c) => c.toolCallId === rootToolCallId);
    if (hit) return hit;
  }
  return null;
}

function walkSubagentLineage(
  rootCall: NormalizedToolCall,
  pathToolCallIds: readonly string[],
  rootToolCallId: string,
): NormalizedToolCall | null {
  const startIdx = pathToolCallIds[0] === rootToolCallId ? 1 : 0;
  let current: NormalizedToolCall = rootCall;
  for (let i = startIdx; i < pathToolCallIds.length; i += 1) {
    const targetId = pathToolCallIds[i];
    const children = current.subagent?.toolCalls;
    if (!children || children.length === 0) return null;
    const match = children.find((child) => child.toolCallId === targetId);
    if (!match) return null;
    current = childToolCallToNormalized(match);
  }
  return current;
}

export function resolveLiveOrPersistedSubagent(
  state: DaemonState,
  entry: SubagentPaneEntry,
): ResolvedSubagentResult {
  const scopeKey = toScopeKey(entry.conversationId, entry.threadId ?? null);
  const liveMatch = !entry.messageId
    ? findRootCallInActiveTurns(state.activeTurnsByScope[scopeKey], entry.rootToolCallId, entry.turnId)
    : null;
  const msgMatch = findRootCallInMessages(state.messagesByScope[scopeKey], entry.rootToolCallId, entry.messageId);
  const fallbackLive =
    !liveMatch && !msgMatch && entry.messageId
      ? findRootCallInActiveTurns(state.activeTurnsByScope[scopeKey], entry.rootToolCallId, entry.turnId)
      : null;
  const resolvedLive = liveMatch ?? fallbackLive;
  const rootCall = resolvedLive?.call ?? msgMatch;
  if (!rootCall) return { call: null, subagent: null, isLive: false };

  const targetCall = walkSubagentLineage(rootCall, entry.pathToolCallIds, entry.rootToolCallId);
  if (!targetCall) return { call: null, subagent: null, isLive: false };
  return {
    call: targetCall,
    subagent: targetCall.subagent ?? null,
    isLive: resolvedLive?.isLive ?? false,
  };
}
