/**
 * Purpose: Bounded read-only JSONL transcript parser for Antigravity native subagent sessions.
 * Context: Parses PLANNER_RESPONSE, GENERIC FIFO tool outputs, ERROR_MESSAGE, and prompt steps with strict size caps.
 * Exports/Usage: Export ParsedAgyTranscript, RawAgyStep, parseAgySubagentTranscriptJsonl, and transcriptHasPromptSnippet.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ./antigravity-transcript-helpers.ts, ./tool-normalize.ts.
 */
import type { SubagentChildToolCall } from '@multiagent/agent-bridge/contracts';
import {
  computeDurationMs,
  extractCleanUserText,
  parseGenericOutput,
} from './antigravity-transcript-helpers.ts';
import {
  applyBgTaskSystemMessage,
  createBgTaskTracker,
  hasActiveBlockingBgTasks,
  isRunningBgGenericStep,
  recordRunningBgTask,
  type BgTaskTracker,
} from './agy-bg-task-tracker.ts';
import { inspectActiveBgTasks, type ActiveBgTaskDiagnostic } from './agy-bg-task-inspector.ts';
import { normalizeToolCall } from './tool-normalize.ts';

export interface RawAgyToolCall {
  id?: string;
  name?: string;
  args?: unknown;
  arguments?: unknown;
}

export interface RawAgyStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  response?: string;
  model?: string;
  thinking?: string;
  thought?: string;
  error?: string;
  tool_calls?: RawAgyToolCall[];
}

export interface ParsedAgyTranscript {
  status: 'running' | 'completed' | 'failed';
  model?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  prompt?: string;
  thinking?: string;
  toolCalls: SubagentChildToolCall[];
  finalOutput?: string;
  isLikelyRunning: boolean;
  activeBgTasks?: ActiveBgTaskDiagnostic[];
}

interface ParseAcc {
  model?: string;
  startedAt?: string;
  completedAt?: string;
  prompt?: string;
  systemPrompt?: string;
  thinkingParts: string[];
  toolCalls: SubagentChildToolCall[];
  pendingFifo: SubagentChildToolCall[];
  bgTasks: BgTaskTracker;
  finalOutput?: string;
  lastOutcomeError: boolean;
  stepCount: number;
}

const MAX_TOOL_CALLS = 120;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const MAX_FINAL_OUTPUT_CHARS = 12_000;
const MAX_THINKING_CHARS = 12_000;
const MAX_PROMPT_CHARS = 4_000;
const RUNNING_MTIME_WINDOW_MS = 15_000;

function capText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function toChildToolCall(tc: RawAgyToolCall, stepIdx: number, callIdx: number): SubagentChildToolCall {
  const toolCallId = readTrimmedString(tc.id) ?? `agy_tc_${stepIdx}_${callIdx}`;
  const rawName = readTrimmedString(tc.name) ?? 'unknown_tool';
  const rawArgs = tc.args !== undefined ? tc.args : tc.arguments;
  const norm = normalizeToolCall({ toolCallId, rawName, rawArgs, status: 'running' });
  return {
    toolCallId: norm.toolCallId,
    canonicalName: norm.canonicalName,
    kind: norm.kind,
    ...(norm.serverName ? { serverName: norm.serverName } : {}),
    toolName: norm.toolName,
    ...(norm.summary ? { summary: norm.summary } : {}),
    arguments: norm.arguments,
    status: 'running',
  };
}

function applyPlannerStep(step: RawAgyStep, stepIdx: number, acc: ParseAcc): void {
  const model = readTrimmedString(step.model);
  if (model) acc.model = model;
  const thought = readTrimmedString(step.thinking) ?? readTrimmedString(step.thought);
  if (thought) acc.thinkingParts.push(thought);
  if (Array.isArray(step.tool_calls)) {
    for (let i = 0; i < step.tool_calls.length; i += 1) {
      const call = toChildToolCall(step.tool_calls[i] ?? {}, stepIdx, i);
      acc.toolCalls.push(call);
      acc.pendingFifo.push(call);
    }
  }
  const output = readTrimmedString(step.content) ?? readTrimmedString(step.response);
  if (output) {
    acc.finalOutput = capText(output, MAX_FINAL_OUTPUT_CHARS);
    acc.lastOutcomeError = false;
  }
  if (step.status === 'ERROR' || readTrimmedString(step.error)) {
    acc.lastOutcomeError = true;
  }
}

function applyGenericStep(step: RawAgyStep, acc: ParseAcc): void {
  const errStr = readTrimmedString(step.error) ?? '';
  const isError = step.status === 'ERROR' || errStr.length > 0;
  const rawContent = typeof step.content === 'string' ? step.content : '';
  const body = rawContent ? parseGenericOutput(rawContent).body : '';
  const combined = body && errStr ? `${body}\n${errStr}` : body || errStr;
  const target = acc.pendingFifo.shift();
  if (!isError && isRunningBgGenericStep(step)) {
    recordRunningBgTask(acc.bgTasks, step, target, combined, MAX_TOOL_OUTPUT_CHARS);
    return;
  }
  if (target) {
    target.status = isError ? 'failed' : 'completed';
    if (combined) target.output = capText(combined, MAX_TOOL_OUTPUT_CHARS);
  }
  if (isError) acc.lastOutcomeError = true;
}

function applyErrorStep(step: RawAgyStep, acc: ParseAcc): void {
  acc.lastOutcomeError = true;
  const errText = readTrimmedString(step.error) ?? readTrimmedString(step.content) ?? 'Tool execution error';
  const target = acc.pendingFifo.shift();
  if (target) {
    target.status = 'failed';
    target.output = capText(errText, MAX_TOOL_OUTPUT_CHARS);
  }
}

function applyPromptStep(step: RawAgyStep, acc: ParseAcc): void {
  const raw = readTrimmedString(step.content);
  if (!raw) return;
  if (step.type === 'SYSTEM_MESSAGE') {
    const bg = applyBgTaskSystemMessage(acc.bgTasks, raw, MAX_TOOL_OUTPUT_CHARS);
    if (bg.matched) {
      if (bg.failed) acc.lastOutcomeError = true;
      return;
    }
  }
  const cleaned = capText(extractCleanUserText(raw), MAX_PROMPT_CHARS);
  if (step.type === 'USER_INPUT' && !acc.prompt) {
    acc.prompt = cleaned;
  } else if (step.type === 'SYSTEM_MESSAGE' && !acc.systemPrompt) {
    acc.systemPrompt = cleaned;
  }
}

function applyTranscriptStep(step: RawAgyStep, stepIdx: number, acc: ParseAcc): void {
  acc.stepCount += 1;
  const ts = readTrimmedString(step.created_at);
  if (ts) {
    if (!acc.startedAt) acc.startedAt = ts;
    acc.completedAt = ts;
  }
  if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE') {
    applyPromptStep(step, acc);
    return;
  }
  if (step.type === 'PLANNER_RESPONSE') {
    applyPlannerStep(step, stepIdx, acc);
    return;
  }
  if (step.type === 'GENERIC') {
    applyGenericStep(step, acc);
    return;
  }
  if (step.type === 'ERROR_MESSAGE') {
    applyErrorStep(step, acc);
  }
}

function computeIsLikelyRunning(
  acc: ParseAcc,
  options?: { mtimeMs?: number; nowMs?: number; descriptorState?: string },
): boolean {
  if (hasActiveBlockingBgTasks(acc.bgTasks)) return true;
  if (options?.descriptorState === 'SUBAGENT_STATE_ALIVE') return true;
  if (options?.mtimeMs === undefined) return false;
  const nowMs = options.nowMs ?? Date.now();
  const ageMs = Math.max(0, nowMs - options.mtimeMs);
  return ageMs <= RUNNING_MTIME_WINDOW_MS && (acc.pendingFifo.length > 0 || !acc.finalOutput);
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function finalizeParsedTranscript(
  acc: ParseAcc,
  options?: { mtimeMs?: number; nowMs?: number; descriptorState?: string },
): ParsedAgyTranscript {
  const isLikelyRunning = computeIsLikelyRunning(acc, options);
  const status: ParsedAgyTranscript['status'] = isLikelyRunning ? 'running' : acc.lastOutcomeError ? 'failed' : 'completed';
  const rawThinking = acc.thinkingParts.join('\n\n').trim();
  const thinking = rawThinking ? capText(rawThinking, MAX_THINKING_CHARS) : undefined;
  return omitUndefined({
    status,
    model: acc.model,
    startedAt: acc.startedAt,
    completedAt: acc.completedAt,
    durationMs: computeDurationMs(acc.startedAt, acc.completedAt),
    prompt: acc.prompt ?? acc.systemPrompt,
    thinking,
    toolCalls: acc.toolCalls.slice(-MAX_TOOL_CALLS),
    finalOutput: acc.finalOutput,
    isLikelyRunning,
    activeBgTasks: inspectActiveBgTasks(acc.bgTasks.activeBgTasks, options),
  }) as ParsedAgyTranscript;
}

export function parseAgySubagentTranscriptJsonl(
  rawJsonl: string,
  options?: { mtimeMs?: number; nowMs?: number; descriptorState?: string },
): ParsedAgyTranscript {
  const acc: ParseAcc = {
    thinkingParts: [],
    toolCalls: [],
    pendingFifo: [],
    bgTasks: createBgTaskTracker(),
    lastOutcomeError: false,
    stepCount: 0,
  };
  const lines = rawJsonl.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    try {
      applyTranscriptStep(JSON.parse(trimmed) as RawAgyStep, i, acc);
    } catch {
      // Ignore malformed or partial trailing JSONL lines.
    }
  }
  return finalizeParsedTranscript(acc, options);
}

export function transcriptHasPromptSnippet(tailText: string, snippetLower: string): boolean {
  for (const line of tailText.split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line) as RawAgyStep;
      if ((step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE') && typeof step.content === 'string') {
        if (step.content.replace(/\s+/g, ' ').trim().toLowerCase().includes(snippetLower)) {
          return true;
        }
      }
    } catch {
      // Ignore malformed or partial line.
    }
  }
  return false;
}
