/**
 * Purpose: Tracks live Depth 1 and Depth 2+ AGY subagents (invoke_subagent / CLI claude workers).
 * Context: Routes child ACP sessionId and parentToolCallId notifications into recursive SubagentTrajectory trees.
 * Exports/Usage: Export AgySubagentTracker and extractParentToolCallId from './agy-subagent-tracker.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ./agy-session-helpers.ts, ./subagent-tracker-utils.ts.
 */
import type {
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '../contracts.ts';
import {
  toReplayPayload,
  type DistributiveEventPayload,
  type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';
import {
  MAX_SUBAGENT_DEPTH,
  cloneRootCall,
  computeSubagentDurationMs,
  detectCliSubagentCommand,
  extractTextContent,
  parseCliJsonOutput,
  readNonEmptyString,
  truncateSubagentText,
} from './subagent-tracker-utils.ts';

const AGY_SUBAGENT_TOOLS = new Set(['invoke_subagent', 'spawn_agent', 'agent', 'task']);
const AGY_COMMAND_TOOLS = new Set(['run_command', 'execute_command', 'bash']);

interface TrackedAgyNode {
  readonly toolCallId: string;
  readonly anchorToolCallId: string;
  readonly subagent: SubagentTrajectory;
  readonly depth: number;
  readonly childCalls: Map<string, SubagentChildToolCall>;
  childSessionId?: string;
}

function pickArgString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = readNonEmptyString(args[key]);
    if (val) return val;
  }
  return undefined;
}

export function extractParentToolCallId(
  raw: Record<string, unknown>,
  update: Record<string, unknown>,
): string | undefined {
  return (
    readNonEmptyString(update.parentToolCallId) ??
    readNonEmptyString(raw.parentToolCallId) ??
    readNonEmptyString(update.parent_tool_use_id) ??
    readNonEmptyString(raw.parent_tool_use_id)
  );
}

interface AgySubagentSeedResult {
  readonly subagent: SubagentTrajectory;
  readonly redirectOutputPath?: string;
}

function detectNativeAgySeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult {
  const subagentType =
    pickArgString(call.arguments, ['Role', 'role', 'TypeName', 'typeName', 'AgentName', 'agentName', 'subagent_type', 'subagentType', 'name']) ??
    'subagent';
  const description = pickArgString(call.arguments, ['Description', 'description', 'TaskName', 'taskName', 'title']);
  const prompt = pickArgString(call.arguments, ['Prompt', 'prompt', 'Task', 'task', 'instructions']);
  const model = pickArgString(call.arguments, ['Model', 'model', 'requestedModel']);
  const agentId = pickArgString(call.arguments, ['agentId', 'conversationId', 'sessionId']);
  return {
    subagent: {
      ...(agentId ? { agentId } : {}),
      subagentType,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'agy',
      depth,
      status: 'running',
      startedAt: now,
    },
  };
}

function detectCliAgySeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult | undefined {
  const cli = detectCliSubagentCommand(call.arguments, ['CommandLine', 'command', 'cmd']);
  if (!cli) return undefined;
  return {
    subagent: {
      ...(cli.resumeSessionId ? { agentId: cli.resumeSessionId } : {}),
      subagentType: cli.subagentType,
      description: cli.description,
      prompt: cli.prompt,
      ...(cli.model ? { model: cli.model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'claude-code',
      depth,
      status: 'running',
      startedAt: now,
    },
    ...(cli.redirectOutputPath ? { redirectOutputPath: cli.redirectOutputPath } : {}),
  };
}

function detectAgySubagentSeed(
  call: NormalizedToolCall,
  now: string,
  depth: number,
  parentToolCallId?: string,
): AgySubagentSeedResult | undefined {
  const lower = call.toolName.toLowerCase();
  if (AGY_SUBAGENT_TOOLS.has(lower)) return detectNativeAgySeed(call, now, depth, parentToolCallId);
  if (AGY_COMMAND_TOOLS.has(lower)) return detectCliAgySeed(call, now, depth, parentToolCallId);
  return undefined;
}

function withRedirectOutputPath(
  args: Record<string, unknown>,
  redirectOutputPath?: string,
): Record<string, unknown> {
  if (!redirectOutputPath || readNonEmptyString(args.redirectOutputPath)) return { ...args };
  return { ...args, redirectOutputPath };
}

function finalizeAgySubagent(
  subagent: SubagentTrajectory,
  status: NormalizedToolCall['status'],
  rawOutput: unknown,
  now: string,
): void {
  const jsonMeta = parseCliJsonOutput(rawOutput);
  if (jsonMeta?.agentId && !subagent.agentId) subagent.agentId = jsonMeta.agentId;
  subagent.status = status === 'failed' || jsonMeta?.isError ? 'failed' : 'completed';
  subagent.completedAt = now;
  const durationMs = computeSubagentDurationMs(subagent.startedAt, now);
  if (durationMs !== undefined) subagent.durationMs = durationMs;
  const plainText = extractTextContent(rawOutput);
  const out = jsonMeta?.finalOutput ?? (subagent.finalOutput || plainText || subagent.textBuffer);
  if (out) subagent.finalOutput = truncateSubagentText(out);
}

export class AgySubagentTracker {
  readonly #rootCalls = new Map<string, NormalizedToolCall>();
  readonly #nodes = new Map<string, TrackedAgyNode>();
  readonly #childToOwner = new Map<string, TrackedAgyNode>();
  readonly #sessionToNode = new Map<string, TrackedAgyNode>();
  readonly #activeOrder: string[] = [];

  processNotification(input: {
    raw: Record<string, unknown>;
    update: Record<string, unknown>;
    externalSessionId: string;
    allowedServerNames: readonly string[];
    normalizeToolFrame: ToolNotificationNormalizer;
    now: string;
  }): DistributiveEventPayload | undefined {
    const rawSessionId = readNonEmptyString(input.raw.sessionId);
    const parentToolCallId = extractParentToolCallId(input.raw, input.update);
    const isForeignSession = Boolean(rawSessionId && input.externalSessionId && rawSessionId !== input.externalSessionId);
    if (isForeignSession || parentToolCallId) {
      if (!this.#canRouteChild(rawSessionId, parentToolCallId)) return undefined;
      const childPayload = toReplayPayload(input.update, input.allowedServerNames, input.normalizeToolFrame);
      if (!childPayload) return undefined;
      const updatedRoot = this.#handleChildPayload({ rawSessionId, parentToolCallId, payload: childPayload, now: input.now });
      return updatedRoot ? ({ kind: 'tool_call_update', call: updatedRoot } as DistributiveEventPayload) : undefined;
    }
    const payload = toReplayPayload(input.update, input.allowedServerNames, input.normalizeToolFrame);
    if (!payload) return undefined;
    return payload.kind === 'tool_call' || payload.kind === 'tool_call_update'
      ? ({ ...payload, call: this.#onRootToolEvent(payload.call, input.now) } as DistributiveEventPayload)
      : payload;
  }

  #canRouteChild(rawSessionId?: string, parentToolCallId?: string): boolean {
    if (parentToolCallId && (this.#nodes.has(parentToolCallId) || this.#childToOwner.has(parentToolCallId))) return true;
    if (rawSessionId && this.#sessionToNode.has(rawSessionId)) return true;
    return this.#activeOrder.length > 0;
  }

  #onRootToolEvent(call: NormalizedToolCall, now: string): NormalizedToolCall {
    const existing = this.#rootCalls.get(call.toolCallId);
    if (!existing) {
      const seedResult = detectAgySubagentSeed(call, now, 1);
      if (!seedResult) return call;
      const args = withRedirectOutputPath(call.arguments, seedResult.redirectOutputPath);
      const tracked: NormalizedToolCall = { ...call, arguments: args, subagent: seedResult.subagent };
      this.#rootCalls.set(call.toolCallId, tracked);
      const node = this.#registerNode(call.toolCallId, call.toolCallId, seedResult.subagent, 1, seedResult.subagent.agentId);
      if (call.status === 'completed' || call.status === 'failed') {
        finalizeAgySubagent(seedResult.subagent, call.status, call.output, now);
        this.#deactivateNode(node.toolCallId);
      }
      return cloneRootCall(tracked);
    }
    existing.status = call.status;
    if (Object.keys(call.arguments).length > 0) existing.arguments = { ...existing.arguments, ...call.arguments };
    if (call.output !== undefined) existing.output = call.output;
    const node = this.#nodes.get(call.toolCallId);
    if (existing.subagent && node) {
      const jsonMeta = parseCliJsonOutput(call.output);
      if (jsonMeta?.agentId && !node.childSessionId) this.#bindSession(node, jsonMeta.agentId);
      if (call.status === 'completed' || call.status === 'failed') {
        finalizeAgySubagent(existing.subagent, call.status, call.output, now);
        this.#deactivateNode(node.toolCallId);
      }
    }
    return cloneRootCall(existing);
  }

  #handleChildPayload(input: {
    rawSessionId?: string;
    parentToolCallId?: string;
    payload: DistributiveEventPayload;
    now: string;
  }): NormalizedToolCall | undefined {
    const node = this.#resolveChildNode(input.rawSessionId, input.parentToolCallId);
    if (!node) return undefined;
    if (input.rawSessionId && !node.childSessionId) this.#bindSession(node, input.rawSessionId);
    const { payload, now } = input;
    if (payload.kind === 'thinking_delta') {
      node.subagent.thinking = `${node.subagent.thinking ?? ''}${payload.delta}`;
    } else if (payload.kind === 'text_delta') {
      node.subagent.textBuffer = `${node.subagent.textBuffer ?? ''}${payload.delta}`;
      if (node.subagent.textBuffer.trim()) node.subagent.finalOutput = truncateSubagentText(node.subagent.textBuffer);
    } else if (payload.kind === 'tool_call' || payload.kind === 'tool_call_update') {
      this.#applyChildToolCall(node, payload.call, now);
    } else {
      return undefined;
    }
    const root = this.#rootCalls.get(node.anchorToolCallId);
    return root ? cloneRootCall(root) : undefined;
  }

  #applyChildToolCall(node: TrackedAgyNode, call: NormalizedToolCall, now: string): void {
    const existing = node.childCalls.get(call.toolCallId);
    const outText = call.output !== undefined ? truncateSubagentText(extractTextContent(call.output)) : undefined;
    if (!existing) {
      const nestedResult = node.depth < MAX_SUBAGENT_DEPTH ? detectAgySubagentSeed(call, now, node.depth + 1, node.toolCallId) : undefined;
      const child: SubagentChildToolCall = {
        toolCallId: call.toolCallId,
        canonicalName: call.canonicalName,
        kind: call.kind,
        ...(call.serverName ? { serverName: call.serverName } : {}),
        toolName: call.toolName,
        arguments: withRedirectOutputPath(call.arguments, nestedResult?.redirectOutputPath),
        status: call.status,
        ...(outText !== undefined ? { output: outText } : {}),
        ...(nestedResult ? { subagent: nestedResult.subagent } : {}),
      };
      node.subagent.toolCalls ??= [];
      node.subagent.toolCalls.push(child);
      node.childCalls.set(child.toolCallId, child);
      this.#childToOwner.set(child.toolCallId, node);
      if (nestedResult) {
        const nestedNode = this.#registerNode(child.toolCallId, node.anchorToolCallId, nestedResult.subagent, node.depth + 1, nestedResult.subagent.agentId);
        if (call.status === 'completed' || call.status === 'failed') {
          finalizeAgySubagent(nestedResult.subagent, call.status, call.output, now);
          this.#deactivateNode(nestedNode.toolCallId);
        }
      }
      return;
    }
    existing.status = call.status;
    if (Object.keys(call.arguments).length > 0) existing.arguments = { ...existing.arguments, ...call.arguments };
    if (outText !== undefined) existing.output = outText;
    if (existing.subagent && (call.status === 'completed' || call.status === 'failed')) {
      finalizeAgySubagent(existing.subagent, call.status, call.output, now);
      this.#deactivateNode(existing.toolCallId);
    }
  }

  #registerNode(
    toolCallId: string,
    anchorToolCallId: string,
    subagent: SubagentTrajectory,
    depth: number,
    boundSessionId?: string,
  ): TrackedAgyNode {
    const node: TrackedAgyNode = { toolCallId, anchorToolCallId, subagent, depth, childCalls: new Map() };
    this.#nodes.set(toolCallId, node);
    this.#activeOrder.push(toolCallId);
    if (boundSessionId) this.#bindSession(node, boundSessionId);
    return node;
  }

  #bindSession(node: TrackedAgyNode, sessionId: string): void {
    node.childSessionId = sessionId;
    node.subagent.agentId ??= sessionId;
    this.#sessionToNode.set(sessionId, node);
  }

  #deactivateNode(toolCallId: string): void {
    const idx = this.#activeOrder.lastIndexOf(toolCallId);
    if (idx >= 0) this.#activeOrder.splice(idx, 1);
  }

  #resolveChildNode(rawSessionId?: string, parentToolCallId?: string): TrackedAgyNode | undefined {
    if (parentToolCallId) {
      const direct = this.#nodes.get(parentToolCallId);
      if (direct) return direct;
      const owner = this.#childToOwner.get(parentToolCallId);
      if (owner && owner.depth < MAX_SUBAGENT_DEPTH) {
        const child = owner.childCalls.get(parentToolCallId);
        if (child) {
          child.subagent ??= {
            subagentType: child.toolName,
            harness: 'agy',
            depth: owner.depth + 1,
            parentToolCallId: owner.toolCallId,
            status: 'running',
          };
          return this.#registerNode(parentToolCallId, owner.anchorToolCallId, child.subagent, owner.depth + 1);
        }
      }
    }
    if (rawSessionId && this.#sessionToNode.has(rawSessionId)) return this.#sessionToNode.get(rawSessionId);
    for (let i = this.#activeOrder.length - 1; i >= 0; i -= 1) {
      const node = this.#nodes.get(this.#activeOrder[i]!);
      if (node && !node.childSessionId) return node;
    }
    const latestId = this.#activeOrder[this.#activeOrder.length - 1];
    return latestId ? this.#nodes.get(latestId) : undefined;
  }
}
