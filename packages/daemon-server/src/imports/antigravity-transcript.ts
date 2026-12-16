/**
 * Purpose: Parses Antigravity transcript_full.jsonl / transcript.jsonl logs into structured messages and trajectories.
 * Context: Preserves full thinking, polymorphic tool_calls, GENERIC tool outputs, durations, and subagent handoffs.
 * Exports/Usage: Export resolveAntigravityTranscriptPath, scanTranscriptModel, and parseAntigravityTranscript.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./types.ts, and ./tool-normalize.ts.
 */
import fs from 'node:fs';
import { detectToolOutputFailure } from '@multiagent/agent-bridge';
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import {
  computeDurationMs,
  extractCleanUserText,
  extractSubagentMessage,
  hasExitPlanModeToolCall,
  loadSubagentDescriptors,
  parseGenericOutput,
  resolveAntigravityTranscriptPath,
  scanTranscriptModel,
  type RawTranscriptStep,
  type SubagentDescriptorInfo,
} from './antigravity-transcript-helpers.ts';
import { normalizeToolCall, truncateToolOutput } from './tool-normalize.ts';
import type { ImportSourceId, MessageTrajectoryMeta, ParsedImportedMessage } from './types.ts';

export { loadSubagentDescriptors, resolveAntigravityTranscriptPath, scanTranscriptModel };

interface MutableTurn {
  startedAt?: string;
  completedAt?: string;
  model?: string;
  stepCount: number;
  thinkingParts: string[];
  contentParts: string[];
  toolCalls: NormalizedToolCall[];
  pendingFifo: NormalizedToolCall[];
}

export interface ParsedTranscriptResult {
  readonly messages: readonly ParsedImportedMessage[];
  readonly launchModel: string | null;
  readonly latestModel: string | null;
  readonly totalToolCallCount: number;
  readonly totalThinkingChars: number;
  readonly parsedStepCount: number;
}

function ensureTurn(current: MutableTurn | undefined, timestamp?: string, model?: string): MutableTurn {
  if (current) {
    if (!current.startedAt && timestamp) current.startedAt = timestamp;
    if (timestamp) current.completedAt = timestamp;
    if (model) current.model = model;
    return current;
  }
  return {
    startedAt: timestamp,
    completedAt: timestamp,
    model,
    stepCount: 0,
    thinkingParts: [],
    contentParts: [],
    toolCalls: [],
    pendingFifo: [],
  };
}

function finalizeTurnMessage(
  turn: MutableTurn,
  turnIndex: number,
  options: { source: ImportSourceId; externalId: string; partnerId: string; agentName: string | null },
): ParsedImportedMessage | undefined {
  const thinking = turn.thinkingParts.join('\n\n').trim();
  let content = turn.contentParts.join('\n\n').trim();
  if (!content) {
    if (turn.toolCalls.length > 0) {
      content = `[Executed ${turn.toolCalls.length} tool steps]`;
    } else if (thinking) {
      content = '[Thinking recorded]';
    } else {
      return undefined;
    }
  }
  const durationMs = computeDurationMs(turn.startedAt, turn.completedAt);
  const trajectory: MessageTrajectoryMeta = {
    ...(thinking ? { thinking } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
    ...(turn.model ? { model: turn.model } : {}),
    agentName: options.agentName,
    stepCount: turn.stepCount,
    toolCalls: turn.toolCalls,
  };
  return {
    senderKind: 'partner',
    senderId: options.partnerId,
    content,
    createdAt: turn.completedAt ?? turn.startedAt ?? new Date(0).toISOString(),
    turnId: `agy_turn_${turnIndex}`,
    meta: {
      trajectory,
      importedFrom: { source: options.source, externalId: options.externalId },
    },
  };
}

function applyPlannerStep(
  step: RawTranscriptStep,
  stepIdx: number,
  turn: MutableTurn,
): void {
  turn.stepCount += 1;
  if (typeof step.thinking === 'string' && step.thinking.trim()) {
    turn.thinkingParts.push(step.thinking.trim());
  }
  if (Array.isArray(step.tool_calls)) {
    for (let i = 0; i < step.tool_calls.length; i += 1) {
      const tc = step.tool_calls[i];
      const normalized = normalizeToolCall({
        toolCallId: `agy_${step.step_index ?? stepIdx}_${i}`,
        rawName: typeof tc.name === 'string' ? tc.name : 'unknown_tool',
        rawArgs: tc.args,
        status: 'pending',
      });
      turn.toolCalls.push(normalized);
      turn.pendingFifo.push(normalized);
    }
  }
  if (typeof step.content === 'string' && step.content.trim()) {
    turn.contentParts.push(step.content.trim());
  }
}

const SUBAGENT_SPAWNER_TOOL_RE = /^(?:invoke_subagent|task|agent|subagent|spawn_agent|spawn_subagent|run_agent|run_subagent|call_agent|call_subagent|start_subagent|launch_subagent|browser_subagent)$/i;

function isSubagentSpawnerTool(call: NormalizedToolCall): boolean {
  const name = call.toolName.trim().toLowerCase();
  const canonical = call.canonicalName.trim().toLowerCase();
  if (SUBAGENT_SPAWNER_TOOL_RE.test(name) || SUBAGENT_SPAWNER_TOOL_RE.test(canonical)) return true;
  return canonical.includes('__spawn_subagent') || canonical.includes('__invoke_subagent');
}

function applyGenericStep(
  step: RawTranscriptStep,
  turn: MutableTurn,
  spawnedSubagentCalls: Map<string, NormalizedToolCall>,
): void {
  turn.stepCount += 1;
  const parsed = parseGenericOutput(typeof step.content === 'string' ? step.content : '');
  if (parsed.completedAt) turn.completedAt = parsed.completedAt;
  const nextCall = turn.pendingFifo.shift();
  if (!nextCall) return;
  const outputText = truncateToolOutput(parsed.body);
  nextCall.output = outputText;
  nextCall.status = detectToolOutputFailure(parsed.body, step) ? 'failed' : 'completed';
  if (!isSubagentSpawnerTool(nextCall)) return;
  const convMatch = /"conversationId"\s*:\s*"([a-z0-9_-]{4,})"/i.exec(outputText);
  if (convMatch) {
    const agentId = convMatch[1];
    spawnedSubagentCalls.set(agentId, nextCall);
    nextCall.subagent = {
      agentId,
      ...(typeof nextCall.arguments.subagent_type === 'string' ? { subagentType: nextCall.arguments.subagent_type } : {}),
      ...(typeof nextCall.arguments.description === 'string' ? { description: nextCall.arguments.description } : {}),
      status: 'running',
    };
  }
}

function attachSubagentHandoff(
  rawContent: string,
  spawnedSubagentCalls: Map<string, NormalizedToolCall>,
  subagentMap: Map<string, SubagentDescriptorInfo>,
): void {
  const msg = extractSubagentMessage(rawContent);
  if (!msg) return;
  const call = spawnedSubagentCalls.get(msg.senderId);
  if (!call) return;
  const info = subagentMap.get(msg.senderId);
  const label = info?.typeName ? `${info.typeName} (${msg.senderId})` : msg.senderId;
  const existing = typeof call.output === 'string' ? call.output : '';
  call.output = truncateToolOutput(`${existing}\n\n[Subagent Handoff · ${label}]\n${msg.summary}`.trim());
  call.subagent = {
    ...call.subagent,
    agentId: msg.senderId,
    ...(info?.typeName ? { subagentType: info.typeName } : {}),
    status: 'completed',
    finalOutput: msg.summary,
  };
}

interface ParserContext {
  readonly input: {
    rootDir: string;
    source: ImportSourceId;
    externalId: string;
    partnerId: string;
    agentName: string | null;
  };
  readonly subagentMap: Map<string, SubagentDescriptorInfo>;
  readonly spawnedSubagentCalls: Map<string, NormalizedToolCall>;
  readonly messages: ParsedImportedMessage[];
  activeTurn?: MutableTurn;
  firstModel: string | null;
  launchModel: string | null;
  latestModel: string | null;
  inPlanExecution: boolean;
  turnCounter: number;
  parsedStepCount: number;
}

function flushActiveTurn(ctx: ParserContext): void {
  if (!ctx.activeTurn) return;
  const msg = finalizeTurnMessage(ctx.activeTurn, ctx.turnCounter, ctx.input);
  if (msg) {
    ctx.messages.push(msg);
    ctx.turnCounter += 1;
  }
  ctx.activeTurn = undefined;
}

function handleErrorStep(step: RawTranscriptStep, ctx: ParserContext): void {
  if (!ctx.activeTurn) return;
  ctx.activeTurn.stepCount += 1;
  const failedCall = ctx.activeTurn.pendingFifo.shift();
  const errText = truncateToolOutput(typeof step.error === 'string' ? step.error : 'Tool execution error');
  if (failedCall) {
    failedCall.output = errText;
    failedCall.status = 'failed';
  } else {
    ctx.activeTurn.thinkingParts.push(`[System error]: ${errText}`);
  }
}

function handleUserInputStep(step: RawTranscriptStep, ctx: ParserContext): void {
  ctx.inPlanExecution = false;
  flushActiveTurn(ctx);
  const text = extractCleanUserText(typeof step.content === 'string' ? step.content : '');
  if (!text) return;
  ctx.messages.push({
    senderKind: 'user',
    senderId: 'user',
    content: text,
    createdAt: step.created_at ?? new Date(0).toISOString(),
    meta: { importedFrom: { source: ctx.input.source, externalId: ctx.input.externalId } },
  });
}

function handleTranscriptStep(step: RawTranscriptStep, idx: number, ctx: ParserContext): void {
  ctx.parsedStepCount += 1;
  if (step.type === 'USER_INPUT') { handleUserInputStep(step, ctx); return; }
  if (step.type === 'PLANNER_RESPONSE') {
    const stepModel = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : undefined;
    if (stepModel) {
      if (!ctx.firstModel) ctx.firstModel = stepModel;
      ctx.latestModel = stepModel;
      if (!ctx.inPlanExecution) ctx.launchModel = stepModel;
    }
    if (hasExitPlanModeToolCall(step)) ctx.inPlanExecution = true;
    ctx.activeTurn = ensureTurn(ctx.activeTurn, step.created_at, stepModel ?? ctx.latestModel ?? undefined);
    applyPlannerStep(step, idx, ctx.activeTurn);
    return;
  }
  if (step.type === 'GENERIC') {
    ctx.activeTurn = ensureTurn(ctx.activeTurn, step.created_at, ctx.latestModel ?? undefined);
    applyGenericStep(step, ctx.activeTurn, ctx.spawnedSubagentCalls);
    return;
  }
  if (step.type === 'ERROR_MESSAGE') { handleErrorStep(step, ctx); return; }
  if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
    attachSubagentHandoff(step.content, ctx.spawnedSubagentCalls, ctx.subagentMap);
  }
  if (
    (step.type === 'SYSTEM_MESSAGE' || step.type === 'CHECKPOINT') &&
    ctx.activeTurn &&
    ctx.activeTurn.contentParts.length > 0 &&
    ctx.activeTurn.pendingFifo.length === 0
  ) {
    flushActiveTurn(ctx);
  }
}

function computeTotals(messages: readonly ParsedImportedMessage[]): {
  totalToolCallCount: number;
  totalThinkingChars: number;
} {
  let totalToolCallCount = 0;
  let totalThinkingChars = 0;
  for (const msg of messages) {
    const traj = msg.meta?.trajectory;
    if (!traj) continue;
    totalToolCallCount += traj.toolCalls.length;
    totalThinkingChars += traj.thinking?.length ?? 0;
  }
  return { totalToolCallCount, totalThinkingChars };
}

export function parseAntigravityTranscript(input: {
  transcriptPath: string;
  rootDir: string;
  source: ImportSourceId;
  externalId: string;
  partnerId: string;
  agentName: string | null;
}): ParsedTranscriptResult {
  const ctx: ParserContext = {
    input,
    subagentMap: loadSubagentDescriptors(input.rootDir, input.externalId),
    spawnedSubagentCalls: new Map<string, NormalizedToolCall>(),
    messages: [],
    firstModel: null,
    launchModel: null,
    latestModel: null,
    inPlanExecution: false,
    turnCounter: 0,
    parsedStepCount: 0,
  };
  const lines = fs.readFileSync(input.transcriptPath, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      handleTranscriptStep(JSON.parse(trimmed) as RawTranscriptStep, i, ctx);
    } catch {
      // Ignore malformed JSONL lines.
    }
  }
  flushActiveTurn(ctx);
  const { totalToolCallCount, totalThinkingChars } = computeTotals(ctx.messages);
  return {
    messages: ctx.messages,
    launchModel: ctx.launchModel ?? ctx.firstModel,
    latestModel: ctx.latestModel,
    totalToolCallCount,
    totalThinkingChars,
    parsedStepCount: ctx.parsedStepCount,
  };
}
