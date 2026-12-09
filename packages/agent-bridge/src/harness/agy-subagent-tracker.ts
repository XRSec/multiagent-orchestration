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
  AGY_SUBAGENT_TOOLS,
  MAX_SUBAGENT_DEPTH,
  cloneRootCall,
  computeSubagentDurationMs,
  detectAgySubagentSeed,
  extractSendMessageFields,
  extractSubagentSessionHint,
  extractTextContent,
  hasFinalSubagentOutput,
  isSendMessageTool,
  parseCliJsonOutput,
  readNonEmptyString,
  truncateSubagentText,
  withRedirectOutputPath,
  type AgySubagentSeedResult,
} from './subagent-tracker-utils.ts';

interface TrackedAgyNode {
  readonly toolCallId: string;
  readonly anchorToolCallId: string;
  readonly subagent: SubagentTrajectory;
  readonly depth: number;
  readonly childCalls: Map<string, SubagentChildToolCall>;
  childSessionId?: string;
  activeSegmentStartedAt?: string;
  accumulatedDurationMs: number;
  lastChildActivityAt?: string;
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

function finalizeNodeDuration(node: TrackedAgyNode, endAt: string): void {
  const segmentStart = node.activeSegmentStartedAt ?? node.subagent.startedAt;
  const segmentMs = computeSubagentDurationMs(segmentStart, endAt) ?? 0;
  const totalMs = Math.max(0, node.accumulatedDurationMs + segmentMs);
  node.accumulatedDurationMs = totalMs;
  node.activeSegmentStartedAt = undefined;
  if (segmentStart || node.accumulatedDurationMs > 0) node.subagent.durationMs = totalMs;
}

function pickBoundedEndTime(node: TrackedAgyNode, now: string): string {
  if (!node.lastChildActivityAt) return now;
  const activityMs = Date.parse(node.lastChildActivityAt);
  const nowMs = Date.parse(now);
  const startStr = node.activeSegmentStartedAt ?? node.subagent.startedAt;
  const startMs = startStr ? Date.parse(startStr) : Number.NEGATIVE_INFINITY;
  if (Number.isFinite(activityMs) && Number.isFinite(nowMs) && activityMs <= nowMs && activityMs >= startMs) {
    return node.lastChildActivityAt;
  }
  return now;
}

function finalizeAgySubagent(
  node: TrackedAgyNode,
  status: NormalizedToolCall['status'],
  rawOutput: unknown,
  now: string,
): void {
  const { subagent } = node;
  const jsonMeta = parseCliJsonOutput(rawOutput);
  if (jsonMeta?.agentId && !subagent.agentId) subagent.agentId = jsonMeta.agentId;
  subagent.status = status === 'failed' || jsonMeta?.isError ? 'failed' : 'completed';
  subagent.completedAt = now;
  finalizeNodeDuration(node, now);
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
  #externalSessionId?: string;

  processNotification(input: {
    raw: Record<string, unknown>;
    update: Record<string, unknown>;
    externalSessionId: string;
    allowedServerNames: readonly string[];
    normalizeToolFrame: ToolNotificationNormalizer;
    now: string;
  }): DistributiveEventPayload | undefined {
    if (input.externalSessionId) this.#externalSessionId = input.externalSessionId;
    const rawSessionId = readNonEmptyString(input.raw.sessionId);
    const parentToolCallId = extractParentToolCallId(input.raw, input.update);
    if ((rawSessionId && input.externalSessionId && rawSessionId !== input.externalSessionId) || parentToolCallId) {
      return this.#routeChildNotification(rawSessionId, parentToolCallId, input);
    }
    const payload = toReplayPayload(input.update, input.allowedServerNames, input.normalizeToolFrame);
    if (!payload) return undefined;
    if (payload.kind !== 'tool_call' && payload.kind !== 'tool_call_update') return payload;
    return { ...payload, call: this.#onRootToolEvent(payload.call, input.now) } as DistributiveEventPayload;
  }

  #routeChildNotification(
    rawSessionId: string | undefined,
    parentToolCallId: string | undefined,
    input: {
      update: Record<string, unknown>;
      allowedServerNames: readonly string[];
      normalizeToolFrame: ToolNotificationNormalizer;
      now: string;
    },
  ): DistributiveEventPayload | undefined {
    if (!this.#canRouteChild(rawSessionId, parentToolCallId)) return undefined;
    const childPayload = toReplayPayload(input.update, input.allowedServerNames, input.normalizeToolFrame);
    if (!childPayload) return undefined;
    const updatedRoot = this.#handleChildPayload({ rawSessionId, parentToolCallId, payload: childPayload, now: input.now });
    return updatedRoot ? ({ kind: 'tool_call_update', call: updatedRoot } as DistributiveEventPayload) : undefined;
  }

  finalizeActiveSubagents(now: string, terminalStatus: 'completed' | 'failed'): NormalizedToolCall[] {
    const activeIds = [...this.#activeOrder];
    this.#activeOrder.length = 0;
    const settledAnchors = new Set<string>();
    for (const toolCallId of activeIds) {
      const node = this.#nodes.get(toolCallId);
      if (!node || (node.subagent.status !== 'running' && node.subagent.status !== 'pending')) continue;
      const endAt = pickBoundedEndTime(node, now);
      finalizeAgySubagent(node, terminalStatus, undefined, endAt);
      this.#setOwnedCallStatus(node, terminalStatus);
      settledAnchors.add(node.anchorToolCallId);
    }
    const settled: NormalizedToolCall[] = [];
    for (const anchorId of settledAnchors) {
      const root = this.#rootCalls.get(anchorId);
      if (root) settled.push(cloneRootCall(root));
    }
    return settled;
  }

  #setOwnedCallStatus(node: TrackedAgyNode, status: NormalizedToolCall['status']): void {
    if (node.toolCallId === node.anchorToolCallId) {
      const root = this.#rootCalls.get(node.anchorToolCallId);
      if (root) root.status = status;
      return;
    }
    const childCall = this.#childToOwner.get(node.toolCallId)?.childCalls.get(node.toolCallId);
    if (childCall) childCall.status = status;
  }

  #isAsyncDispatchAck(
    toolName: string,
    call: NormalizedToolCall,
    subagent: SubagentTrajectory,
  ): boolean {
    return (
      call.status === 'completed' &&
      subagent.harness === 'agy' &&
      AGY_SUBAGENT_TOOLS.has(toolName.trim().toLowerCase()) &&
      !hasFinalSubagentOutput(subagent, call.output)
    );
  }

  #settleSubagentCall(
    node: TrackedAgyNode,
    projectedCall: { status: NormalizedToolCall['status']; toolName: string },
    call: NormalizedToolCall,
    now: string,
  ): void {
    const hint = extractSubagentSessionHint(call.output);
    if (hint) this.#bindSession(node, hint);
    if (call.status !== 'completed' && call.status !== 'failed') return;
    if (node.subagent.status === 'completed' || node.subagent.status === 'failed') {
      projectedCall.status = node.subagent.status;
      return;
    }
    if (this.#isAsyncDispatchAck(projectedCall.toolName, call, node.subagent)) {
      projectedCall.status = 'running';
      node.subagent.status = 'running';
      return;
    }
    finalizeAgySubagent(node, call.status, call.output, now);
    this.#deactivateNode(node.toolCallId);
  }

  #hasUnboundActiveNode(): boolean {
    for (let i = this.#activeOrder.length - 1; i >= 0; i -= 1) {
      const node = this.#nodes.get(this.#activeOrder[i]!);
      if (node && !node.childSessionId) return true;
    }
    return false;
  }

  #canRouteChild(rawSessionId?: string, parentToolCallId?: string): boolean {
    if (parentToolCallId && (this.#nodes.has(parentToolCallId) || this.#childToOwner.has(parentToolCallId))) return true;
    if (rawSessionId && this.#sessionToNode.has(rawSessionId)) return true;
    return rawSessionId ? this.#hasUnboundActiveNode() : false;
  }

  #reactivateNode(node: TrackedAgyNode, now: string): void {
    node.subagent.status = 'running';
    delete node.subagent.completedAt;
    node.activeSegmentStartedAt = now;
    node.lastChildActivityAt = undefined;
    this.#setOwnedCallStatus(node, 'running');
    if (!this.#activeOrder.includes(node.toolCallId)) this.#activeOrder.push(node.toolCallId);
  }

  #handleRootSendMessage(call: NormalizedToolCall, now: string): void {
    if (call.status === 'failed') return;
    const { recipient } = extractSendMessageFields(call.arguments);
    if (!recipient) return;
    const target = this.#sessionToNode.get(recipient);
    if (target && target.subagent.status === 'completed') this.#reactivateNode(target, now);
  }

  #onRootToolEvent(call: NormalizedToolCall, now: string): NormalizedToolCall {
    if (isSendMessageTool(call.toolName)) {
      this.#handleRootSendMessage(call, now);
      return call;
    }
    const existing = this.#rootCalls.get(call.toolCallId);
    if (!existing) {
      const seedResult = detectAgySubagentSeed(call, now, 1);
      if (!seedResult) return call;
      const args = withRedirectOutputPath(call.arguments, seedResult.redirectOutputPath);
      const tracked: NormalizedToolCall = { ...call, arguments: args, subagent: seedResult.subagent };
      this.#rootCalls.set(call.toolCallId, tracked);
      const node = this.#registerNode(call.toolCallId, call.toolCallId, seedResult.subagent, 1, seedResult.subagent.agentId, now);
      this.#settleSubagentCall(node, tracked, call, now);
      return cloneRootCall(tracked);
    }
    existing.status = call.status;
    if (Object.keys(call.arguments).length > 0) existing.arguments = { ...existing.arguments, ...call.arguments };
    if (call.output !== undefined) existing.output = call.output;
    const node = this.#nodes.get(call.toolCallId);
    if (existing.subagent && node) this.#settleSubagentCall(node, existing, call, now);
    return cloneRootCall(existing);
  }

  #touchActivity(node: TrackedAgyNode, now: string): void {
    let current: TrackedAgyNode | undefined = node;
    let guard = 0;
    while (current && guard < MAX_SUBAGENT_DEPTH) {
      if (current.subagent.status === 'running' || current.subagent.status === 'pending') {
        current.lastChildActivityAt = now;
      }
      const parentId: string | undefined = current.subagent.parentToolCallId;
      current = parentId ? this.#nodes.get(parentId) : undefined;
      guard += 1;
    }
  }

  #applyChildPayloadEvent(node: TrackedAgyNode, payload: DistributiveEventPayload, now: string): boolean {
    if (payload.kind === 'thinking_delta') {
      node.subagent.thinking = `${node.subagent.thinking ?? ''}${payload.delta}`;
      return true;
    }
    if (payload.kind === 'text_delta') {
      node.subagent.textBuffer = `${node.subagent.textBuffer ?? ''}${payload.delta}`;
      if (node.subagent.textBuffer.trim()) node.subagent.finalOutput = truncateSubagentText(node.subagent.textBuffer);
      return true;
    }
    if (payload.kind === 'tool_call' || payload.kind === 'tool_call_update') {
      this.#applyChildToolCall(node, payload.call, now);
      return true;
    }
    return false;
  }

  #handleChildPayload(input: {
    rawSessionId?: string;
    parentToolCallId?: string;
    payload: DistributiveEventPayload;
    now: string;
  }): NormalizedToolCall | undefined {
    const node = this.#resolveChildNode(input.rawSessionId, input.parentToolCallId, input.now);
    if (!node) return undefined;
    if (input.rawSessionId && !node.childSessionId) this.#bindSession(node, input.rawSessionId);
    if (node.subagent.status === 'completed' || node.subagent.status === 'failed') return undefined;
    if (!this.#applyChildPayloadEvent(node, input.payload, input.now)) return undefined;
    this.#touchActivity(node, input.now);
    const root = this.#rootCalls.get(node.anchorToolCallId);
    return root ? cloneRootCall(root) : undefined;
  }

  #createChildCallRecord(
    call: NormalizedToolCall,
    nestedResult?: AgySubagentSeedResult,
    outText?: string,
  ): SubagentChildToolCall {
    return {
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
  }

  #isAncestorNode(candidate: TrackedAgyNode, node: TrackedAgyNode): boolean {
    let parentId = node.subagent.parentToolCallId;
    let guard = 0;
    while (parentId && guard < MAX_SUBAGENT_DEPTH) {
      if (parentId === candidate.toolCallId) return true;
      parentId = this.#nodes.get(parentId)?.subagent.parentToolCallId;
      guard += 1;
    }
    return false;
  }

  #isChildReportToParent(node: TrackedAgyNode, recipient: string | undefined): boolean {
    if (!recipient || /^(?:parent|root)$/i.test(recipient)) return true;
    if (this.#externalSessionId && recipient === this.#externalSessionId) return true;
    const target = this.#sessionToNode.get(recipient);
    if (!target) return true;
    return target !== node && this.#isAncestorNode(target, node);
  }

  #reactivatePeerIfNeeded(node: TrackedAgyNode, recipient: string | undefined, status: NormalizedToolCall['status'], now: string): void {
    if (status === 'failed' || !recipient) return;
    const peer = this.#sessionToNode.get(recipient);
    if (peer && peer !== node && peer.subagent.status === 'completed') this.#reactivateNode(peer, now);
  }

  #handleChildSendMessage(
    node: TrackedAgyNode,
    mergedArgs: Record<string, unknown>,
    call: NormalizedToolCall,
    now: string,
  ): void {
    const { recipient, message } = extractSendMessageFields(mergedArgs);
    if (!this.#isChildReportToParent(node, recipient)) {
      this.#reactivatePeerIfNeeded(node, recipient, call.status, now);
      return;
    }
    if (call.status !== 'completed') return;
    const reportText = message ?? (node.subagent.finalOutput || node.subagent.textBuffer || extractTextContent(call.output));
    if (reportText) node.subagent.finalOutput = truncateSubagentText(reportText);
    node.subagent.status = 'completed';
    node.subagent.completedAt = now;
    finalizeNodeDuration(node, now);
    this.#setOwnedCallStatus(node, 'completed');
    this.#deactivateNode(node.toolCallId);
  }

  #createChildToolCall(node: TrackedAgyNode, call: NormalizedToolCall, outText: string | undefined, now: string): void {
    const nestedResult = node.depth < MAX_SUBAGENT_DEPTH ? detectAgySubagentSeed(call, now, node.depth + 1, node.toolCallId) : undefined;
    const child = this.#createChildCallRecord(call, nestedResult, outText);
    node.subagent.toolCalls ??= [];
    node.subagent.toolCalls.push(child);
    node.childCalls.set(child.toolCallId, child);
    this.#childToOwner.set(child.toolCallId, node);
    if (nestedResult) {
      const nestedNode = this.#registerNode(child.toolCallId, node.anchorToolCallId, nestedResult.subagent, node.depth + 1, nestedResult.subagent.agentId, now);
      this.#settleSubagentCall(nestedNode, child, call, now);
    } else if (isSendMessageTool(call.toolName)) {
      this.#handleChildSendMessage(node, child.arguments, call, now);
    }
  }

  #updateChildToolCall(
    node: TrackedAgyNode,
    existing: SubagentChildToolCall,
    call: NormalizedToolCall,
    outText: string | undefined,
    now: string,
  ): void {
    existing.status = call.status;
    if (Object.keys(call.arguments).length > 0) existing.arguments = { ...existing.arguments, ...call.arguments };
    if (outText !== undefined) existing.output = outText;
    const nestedNode = this.#nodes.get(existing.toolCallId);
    if (existing.subagent && nestedNode) {
      this.#settleSubagentCall(nestedNode, existing, call, now);
    } else if (isSendMessageTool(existing.toolName)) {
      this.#handleChildSendMessage(node, existing.arguments, call, now);
    }
  }

  #applyChildToolCall(node: TrackedAgyNode, call: NormalizedToolCall, now: string): void {
    const existing = node.childCalls.get(call.toolCallId);
    const outText = call.output !== undefined ? truncateSubagentText(extractTextContent(call.output)) : undefined;
    if (!existing) {
      this.#createChildToolCall(node, call, outText, now);
      return;
    }
    this.#updateChildToolCall(node, existing, call, outText, now);
  }

  #registerNode(
    toolCallId: string,
    anchorToolCallId: string,
    subagent: SubagentTrajectory,
    depth: number,
    boundSessionId?: string,
    now?: string,
  ): TrackedAgyNode {
    const startedAt = now ?? subagent.startedAt;
    const node: TrackedAgyNode = {
      toolCallId,
      anchorToolCallId,
      subagent,
      depth,
      childCalls: new Map(),
      accumulatedDurationMs: 0,
      ...(startedAt ? { activeSegmentStartedAt: startedAt } : {}),
    };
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

  #resolveByParentToolCallId(parentToolCallId: string, now?: string): TrackedAgyNode | undefined {
    const direct = this.#nodes.get(parentToolCallId);
    if (direct) return direct;
    const owner = this.#childToOwner.get(parentToolCallId);
    if (!owner || owner.depth >= MAX_SUBAGENT_DEPTH) return undefined;
    const child = owner.childCalls.get(parentToolCallId);
    if (!child) return undefined;
    child.subagent ??= {
      subagentType: child.toolName,
      harness: 'agy',
      depth: owner.depth + 1,
      parentToolCallId: owner.toolCallId,
      status: 'running',
      ...(now ? { startedAt: now } : {}),
    };
    return this.#registerNode(parentToolCallId, owner.anchorToolCallId, child.subagent, owner.depth + 1, undefined, now);
  }

  #resolveChildNode(rawSessionId?: string, parentToolCallId?: string, now?: string): TrackedAgyNode | undefined {
    if (parentToolCallId) {
      const byParent = this.#resolveByParentToolCallId(parentToolCallId, now);
      if (byParent) return byParent;
    }
    if (!rawSessionId) return undefined;
    const bound = this.#sessionToNode.get(rawSessionId);
    if (bound) return bound;
    for (let i = this.#activeOrder.length - 1; i >= 0; i -= 1) {
      const node = this.#nodes.get(this.#activeOrder[i]!);
      if (node && !node.childSessionId) return node;
    }
    return undefined;
  }
}
