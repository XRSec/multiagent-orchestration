/**
 * Purpose: Tracks live Depth 1 and Depth 2+ Claude Code subagents via parent_tool_use_id and CLI claude invocations.
 * Context: Prevents child subagent deltas/tools from leaking into root prose while emitting root tool_call_update snapshots.
 * Exports/Usage: Export ClaudeSubagentTracker from './claude-subagent-tracker.ts' for ClaudeSessionHandle.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, ./claude-session-helpers.ts, ./subagent-tracker-utils.ts.
 */
import type {
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '../contracts.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import { asRecord, buildClaudeToolCall, readString } from './claude-session-helpers.ts';
import {
  MAX_SUBAGENT_DEPTH,
  cloneRootCall,
  computeSubagentDurationMs,
  detectCliSubagentCommand,
  extractTextContent,
  parseCliJsonOutput,
  truncateSubagentText,
} from './subagent-tracker-utils.ts';

interface TrackedClaudeNode {
  readonly toolCallId: string;
  readonly anchorToolCallId: string;
  readonly subagent: SubagentTrajectory;
  readonly depth: number;
  readonly childCalls: Map<string, SubagentChildToolCall>;
  streamedText: boolean;
  streamedThinking: boolean;
}

function detectSubagentSeed(
  toolName: string,
  args: Record<string, unknown>,
  now: string,
  depth: number,
  parentToolCallId?: string,
): SubagentTrajectory | undefined {
  if (toolName === 'Agent' || toolName === 'Task') {
    const subagentType =
      readString(args.subagent_type) ?? readString(args.subagentType) ?? readString(args.name) ?? 'subagent';
    const description = readString(args.description);
    const prompt = readString(args.prompt);
    const model = readString(args.model);
    return {
      subagentType,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'claude-code',
      depth,
      status: 'running',
      startedAt: now,
    };
  }
  if (toolName === 'Bash' || toolName === 'bash') {
    const cli = detectCliSubagentCommand(args, ['command', 'cmd']);
    if (!cli) return undefined;
    return {
      subagentType: cli.subagentType,
      description: cli.description,
      prompt: cli.prompt,
      ...(cli.model ? { model: cli.model } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      harness: 'claude-code',
      depth,
      status: 'running',
      startedAt: now,
    };
  }
  return undefined;
}

function finalizeSubagent(
  subagent: SubagentTrajectory,
  block: Record<string, unknown>,
  toolUseResult: unknown,
  now: string,
): void {
  const rawText = extractTextContent(block.content);
  const cliJson = parseCliJsonOutput(rawText);
  const tur = asRecord(toolUseResult);
  const agentId = readString(tur?.agentId) ?? cliJson?.agentId;
  if (agentId) subagent.agentId = agentId;
  const resolvedModel = readString(tur?.resolvedModel);
  if (resolvedModel) subagent.model = resolvedModel;
  subagent.status = block.is_error === true || cliJson?.isError ? 'failed' : 'completed';
  subagent.completedAt = now;
  const durationMs = computeSubagentDurationMs(subagent.startedAt, now);
  if (durationMs !== undefined) subagent.durationMs = durationMs;
  const out = cliJson?.finalOutput ?? (subagent.finalOutput || rawText || subagent.textBuffer);
  if (out) subagent.finalOutput = truncateSubagentText(out);
}

function toChildCall(call: NormalizedToolCall, subagent?: SubagentTrajectory): SubagentChildToolCall {
  return {
    toolCallId: call.toolCallId,
    canonicalName: call.canonicalName,
    kind: call.kind,
    ...(call.serverName ? { serverName: call.serverName } : {}),
    toolName: call.toolName,
    ...(call.summary ? { summary: call.summary } : {}),
    arguments: call.arguments,
    status: call.status,
    ...(subagent ? { subagent } : {}),
  };
}

function enrichSubagentSeed(target: SubagentTrajectory, incoming: SubagentTrajectory): void {
  if (incoming.subagentType && incoming.subagentType !== 'subagent') target.subagentType = incoming.subagentType;
  if (incoming.description) target.description = incoming.description;
  if (incoming.prompt) target.prompt = incoming.prompt;
  if (incoming.model) target.model = incoming.model;
}

export class ClaudeSubagentTracker {
  readonly #allowedServerNames: readonly string[];
  readonly #resultBucket?: McpToolResultBucket;
  readonly #rootCalls = new Map<string, NormalizedToolCall>();
  readonly #nodes = new Map<string, TrackedClaudeNode>();
  readonly #childToOwner = new Map<string, TrackedClaudeNode>();

  constructor(allowedServerNames: readonly string[], resultBucket?: McpToolResultBucket) {
    this.#allowedServerNames = allowedServerNames;
    this.#resultBucket = resultBucket;
  }

  onRootToolCall(call: NormalizedToolCall, now: string): NormalizedToolCall {
    const existing = this.#rootCalls.get(call.toolCallId);
    const seed = detectSubagentSeed(call.toolName, call.arguments, now, 1);
    if (existing) {
      if (Object.keys(call.arguments).length > 0) existing.arguments = call.arguments;
      if (existing.subagent && seed) enrichSubagentSeed(existing.subagent, seed);
      return cloneRootCall(existing);
    }
    if (!seed) return call;
    const tracked: NormalizedToolCall = { ...call, subagent: seed };
    this.#rootCalls.set(call.toolCallId, tracked);
    this.#registerNode(call.toolCallId, call.toolCallId, seed, 1);
    return cloneRootCall(tracked);
  }

  onRootToolResult(
    updated: NormalizedToolCall,
    block: Record<string, unknown>,
    frame: Record<string, unknown>,
    now: string,
  ): NormalizedToolCall {
    const root = this.#rootCalls.get(updated.toolCallId);
    if (!root?.subagent) return updated;
    finalizeSubagent(root.subagent, block, frame.toolUseResult, now);
    root.status = updated.status;
    if (updated.output !== undefined) root.output = updated.output;
    return cloneRootCall(root);
  }

  handleChildStreamEvent(parentToolUseId: string, frame: Record<string, unknown>, now = new Date().toISOString()): NormalizedToolCall | undefined {
    const node = this.#resolveNode(parentToolUseId);
    const event = asRecord(frame.event);
    if (!node || !event) return undefined;
    if (event.type === 'message_start') {
      node.streamedText = false;
      node.streamedThinking = false;
      return undefined;
    }
    if (event.type === 'content_block_start') {
      const block = asRecord(event.content_block);
      if (block?.type === 'tool_use' && readString(block.id) && readString(block.name)) {
        this.#upsertChildToolCall(node, block, now);
        return this.#snapshotAnchor(node.anchorToolCallId);
      }
      return undefined;
    }
    if (event.type !== 'content_block_delta') return undefined;
    const delta = asRecord(event.delta);
    if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
      node.streamedText = true;
      node.subagent.textBuffer = `${node.subagent.textBuffer ?? ''}${delta.text}`;
      return this.#snapshotAnchor(node.anchorToolCallId);
    }
    if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
      node.streamedThinking = true;
      node.subagent.thinking = `${node.subagent.thinking ?? ''}${delta.thinking}`;
      return this.#snapshotAnchor(node.anchorToolCallId);
    }
    return undefined;
  }

  handleChildToolProgress(parentToolUseId: string, frame: Record<string, unknown>, now: string): NormalizedToolCall | undefined {
    const node = this.#resolveNode(parentToolUseId);
    const toolUseId = readString(frame.tool_use_id);
    const toolName = readString(frame.tool_name);
    if (!node || !toolUseId || !toolName || node.childCalls.has(toolUseId)) return undefined;
    this.#upsertChildToolCall(node, { id: toolUseId, name: toolName, input: {} }, now);
    return this.#snapshotAnchor(node.anchorToolCallId);
  }

  handleChildAssistant(
    parentToolUseId: string,
    frame: Record<string, unknown>,
    now: string,
  ): NormalizedToolCall | undefined {
    const node = this.#resolveNode(parentToolUseId);
    if (!node) return undefined;
    const msg = asRecord(frame.message);
    const model = readString(msg?.model);
    if (model) node.subagent.model = model;
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    const flags = { mutated: false, sawText: false, sawThinking: false };
    for (const raw of blocks) {
      const block = asRecord(raw);
      if (block) this.#applyAssistantBlock(node, block, now, flags);
    }
    if (flags.sawText) node.streamedText = false;
    if (flags.sawThinking) node.streamedThinking = false;
    return flags.mutated ? this.#snapshotAnchor(node.anchorToolCallId) : undefined;
  }

  handleChildUser(parentToolUseId: string, frame: Record<string, unknown>, now: string): NormalizedToolCall | undefined {
    const node = this.#resolveNode(parentToolUseId);
    if (!node) return undefined;
    const blocks = Array.isArray(asRecord(frame.message)?.content) ? (asRecord(frame.message)?.content as unknown[]) : [];
    let mutated = false;
    for (const raw of blocks) {
      const block = asRecord(raw);
      const toolUseId = block?.type === 'tool_result' ? readString(block.tool_use_id) : undefined;
      if (!block || !toolUseId) continue;
      const child = node.childCalls.get(toolUseId);
      if (!child) continue;
      child.status = block.is_error === true ? 'failed' : 'completed';
      const outputText = extractTextContent(block.content);
      if (outputText) child.output = truncateSubagentText(outputText);
      else if (child.kind === 'mcp' && child.serverName && this.#resultBucket) {
        const bucketOut = this.#resultBucket.consume(child.serverName, child.toolName, child.arguments);
        if (bucketOut !== undefined) child.output = truncateSubagentText(extractTextContent(bucketOut));
      }
      if (child.subagent) finalizeSubagent(child.subagent, block, frame.toolUseResult, now);
      mutated = true;
    }
    return mutated ? this.#snapshotAnchor(node.anchorToolCallId) : undefined;
  }

  #applyAssistantBlock(
    node: TrackedClaudeNode,
    block: Record<string, unknown>,
    now: string,
    flags: { mutated: boolean; sawText: boolean; sawThinking: boolean },
  ): void {
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      flags.sawThinking = true;
      if (!node.streamedThinking && block.thinking.length > 0) {
        node.subagent.thinking = `${node.subagent.thinking ?? ''}${block.thinking}`;
        flags.mutated = true;
      }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      flags.sawText = true;
      if (!node.streamedText && block.text.length > 0) {
        node.subagent.textBuffer = `${node.subagent.textBuffer ?? ''}${block.text}`;
        flags.mutated = true;
      }
      if (block.text.trim()) {
        node.subagent.finalOutput = truncateSubagentText(block.text);
        flags.mutated = true;
      }
    } else if (block.type === 'tool_use') {
      this.#upsertChildToolCall(node, block, now);
      flags.mutated = true;
    }
  }

  #upsertChildToolCall(node: TrackedClaudeNode, block: Record<string, unknown>, now: string): void {
    const built = buildClaudeToolCall(block, this.#allowedServerNames);
    const nestedSeed =
      node.depth < MAX_SUBAGENT_DEPTH
        ? detectSubagentSeed(built.toolName, built.arguments, now, node.depth + 1, node.toolCallId)
        : undefined;
    const existing = node.childCalls.get(built.toolCallId);
    if (existing) {
      if (built.summary) existing.summary = built.summary;
      if (Object.keys(built.arguments).length > 0) existing.arguments = built.arguments;
      if (existing.subagent && nestedSeed) enrichSubagentSeed(existing.subagent, nestedSeed);
      else if (!existing.subagent && nestedSeed) {
        existing.subagent = nestedSeed;
        this.#registerNode(existing.toolCallId, node.anchorToolCallId, nestedSeed, node.depth + 1);
      }
      return;
    }
    const child = toChildCall(built, nestedSeed);
    node.subagent.toolCalls ??= [];
    node.subagent.toolCalls.push(child);
    node.childCalls.set(child.toolCallId, child);
    this.#childToOwner.set(child.toolCallId, node);
    if (nestedSeed) this.#registerNode(child.toolCallId, node.anchorToolCallId, nestedSeed, node.depth + 1);
  }

  #registerNode(toolCallId: string, anchorToolCallId: string, subagent: SubagentTrajectory, depth: number): TrackedClaudeNode {
    const created: TrackedClaudeNode = {
      toolCallId,
      anchorToolCallId,
      subagent,
      depth,
      childCalls: new Map(),
      streamedText: false,
      streamedThinking: false,
    };
    this.#nodes.set(toolCallId, created);
    return created;
  }

  finalizeAllRunning(status: 'completed' | 'failed', now: string): NormalizedToolCall[] {
    const anchors = new Set<string>();
    for (const node of this.#nodes.values()) {
      if (node.subagent.status !== 'running') continue;
      node.subagent.status = status;
      node.subagent.completedAt = now;
      const durationMs = computeSubagentDurationMs(node.subagent.startedAt, now);
      if (durationMs !== undefined) node.subagent.durationMs = durationMs;
      if (!node.subagent.finalOutput && node.subagent.textBuffer) {
        node.subagent.finalOutput = truncateSubagentText(node.subagent.textBuffer);
      }
      const root = this.#rootCalls.get(node.anchorToolCallId);
      if (root && node.anchorToolCallId === node.toolCallId && root.status === 'running') root.status = status;
      anchors.add(node.anchorToolCallId);
    }
    const updates: NormalizedToolCall[] = [];
    for (const anchorId of anchors) {
      const snap = this.#snapshotAnchor(anchorId);
      if (snap) updates.push(snap);
    }
    return updates;
  }

  #resolveNode(parentToolUseId: string): TrackedClaudeNode | undefined {
    const existing = this.#nodes.get(parentToolUseId);
    if (existing) return existing;
    const owner = this.#childToOwner.get(parentToolUseId);
    if (!owner || owner.depth >= MAX_SUBAGENT_DEPTH) return undefined;
    const child = owner.childCalls.get(parentToolUseId);
    if (!child) return undefined;
    child.subagent ??= {
      subagentType: child.toolName,
      harness: 'claude-code',
      depth: owner.depth + 1,
      parentToolCallId: owner.toolCallId,
      status: 'running',
    };
    return this.#registerNode(parentToolUseId, owner.anchorToolCallId, child.subagent, owner.depth + 1);
  }

  #snapshotAnchor(anchorToolCallId: string): NormalizedToolCall | undefined {
    const root = this.#rootCalls.get(anchorToolCallId);
    return root ? cloneRootCall(root) : undefined;
  }
}
