/**
 * Purpose: Read-only bounded disk resolver and JSONL transcript parser for Antigravity native subagent sessions.
 * Context: Resolves descriptor JSONs and bounded <=2MB transcript tails under AGY CLI brain directories with path-traversal guards.
 * Exports/Usage: Export AgySubagentLookupInput, AgySubagentSessionSnapshot, parseAgySubagentTranscriptJsonl, and resolveAgySubagentSession.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ./antigravity-transcript-helpers.ts, ./tool-normalize.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SubagentChildToolCall } from '@multiagent/agent-bridge/contracts';
import { computeDurationMs, extractCleanUserText, parseGenericOutput } from './antigravity-transcript-helpers.ts';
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

export interface AgySubagentLookupInput {
  conversationId?: string;
  parentExternalSessionId?: string;
  agyAccountId?: string;
  roleLabel?: string;
  promptSnippet?: string;
  startedAt?: string;
  toolCallId?: string;
  stateDir?: string;
  agyRoots?: readonly string[];
}

export interface AgySubagentSessionSnapshot {
  available: boolean;
  reason?: string;
  childConversationId?: string;
  accountId?: string;
  status?: 'pending' | 'running' | 'completed' | 'failed';
  model?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  prompt?: string;
  thinking?: string;
  toolCalls: SubagentChildToolCall[];
  finalOutput?: string;
  isLikelyRunning?: boolean;
  activeBgTasks?: ActiveBgTaskDiagnostic[];
}

export type ParsedAgyTranscript = Omit<AgySubagentSessionSnapshot, 'available' | 'reason' | 'childConversationId' | 'accountId'>;

interface RawAgyToolCall { id?: string; name?: string; args?: unknown; arguments?: unknown; }

interface RawAgyStep {
  type?: string; status?: string; created_at?: string; content?: string; response?: string;
  model?: string; thinking?: string; thought?: string; error?: string; tool_calls?: RawAgyToolCall[];
}

interface DescriptorMatch {
  rootDir: string; realRoot: string; accountId?: string; childConversationId: string;
  score: number; diffMs: number; mtimeMs: number;
}

interface RootEntry { rootDir: string; accountId?: string; }

interface ParseAcc {
  model?: string; startedAt?: string; completedAt?: string; prompt?: string;
  thinkingParts: string[]; toolCalls: SubagentChildToolCall[]; pendingFifo: SubagentChildToolCall[];
  bgTasks: BgTaskTracker; finalOutput?: string; lastOutcomeError: boolean; stepCount: number;
}

const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_PARENT_SCAN_DIRS = 24;
const MAX_TOOL_CALLS = 120;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const MAX_FINAL_OUTPUT_CHARS = 12_000;
const RUNNING_MTIME_WINDOW_MS = 15_000;

function isSafeSegment(value?: string): boolean {
  if (!value) return true;
  if (value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('\0')) return false;
  return value.trim().length > 0;
}

function isInsideRoot(realRoot: string, candidatePath: string): boolean {
  try {
    const realTarget = fs.realpathSync(candidatePath);
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch { return false; }
}

function capText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function extractBracketTag(value?: string): string | undefined {
  if (!value) return undefined;
  const match = /\[([A-Za-z0-9_.:-]{2,64})\]/.exec(value);
  return match?.[1]?.toLowerCase();
}

function extractAccountIdFromRoot(rootDir: string): string | undefined {
  const normalized = path.resolve(rootDir);
  const parts = normalized.split(path.sep);
  const idx = parts.lastIndexOf('accounts');
  if (idx >= 0 && idx + 1 < parts.length && parts[idx + 2] === '.gemini') {
    return parts[idx + 1] || undefined;
  }
  return undefined;
}

function addCandidateRoot(out: RootEntry[], seen: Set<string>, rootDir: string, accountId?: string): void {
  const resolved = path.resolve(rootDir);
  if (seen.has(resolved)) return;
  try {
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch {
    return;
  }
  seen.add(resolved);
  out.push({ rootDir: resolved, accountId: accountId ?? extractAccountIdFromRoot(resolved) });
}

function resolveCandidateAgyRoots(input: AgySubagentLookupInput): RootEntry[] {
  const out: RootEntry[] = [];
  const seen = new Set<string>();
  if (input.agyRoots && input.agyRoots.length > 0) {
    for (const root of input.agyRoots) addCandidateRoot(out, seen, root, input.agyAccountId);
    return out;
  }
  const stateDir = input.stateDir?.trim();
  const accountId = input.agyAccountId?.trim();
  if (stateDir && accountId) {
    addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'accounts', accountId, '.gemini', 'antigravity-cli'), accountId);
  }
  if (stateDir) {
    const accountsDir = path.join(stateDir, 'engines', 'antigravity', 'accounts');
    try {
      for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) addCandidateRoot(out, seen, path.join(accountsDir, entry.name, '.gemini', 'antigravity-cli'), entry.name);
      }
    } catch { /* ignore */ }
    addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'api-home', '.gemini', 'antigravity-cli'));
    addCandidateRoot(out, seen, path.join(stateDir, 'engines', 'antigravity', 'home', '.gemini', 'antigravity-cli'));
  }
  addCandidateRoot(out, seen, path.join(os.homedir(), '.gemini', 'antigravity-cli'));
  return out;
}

function readBoundedTail(filePath: string, realRoot: string): { text: string; mtimeMs: number } | undefined {
  if (!isInsideRoot(realRoot, filePath)) return undefined;
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const readLen = Math.min(stat.size, MAX_TAIL_BYTES);
    const startOffset = Math.max(0, stat.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    while (bytesRead < readLen) {
      const n = fs.readSync(fd, buf, bytesRead, readLen - bytesRead, startOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (startOffset > 0) {
      const nlIdx = text.indexOf('\n');
      text = nlIdx >= 0 ? text.slice(nlIdx + 1) : '';
    }
    return { text, mtimeMs: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

function toChildToolCall(tc: RawAgyToolCall, stepIdx: number, callIdx: number): SubagentChildToolCall {
  const toolCallId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `agy_tc_${stepIdx}_${callIdx}`;
  const rawName = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'unknown_tool';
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

function readStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function appendPlannerTools(step: RawAgyStep, stepIdx: number, acc: ParseAcc): void {
  if (!Array.isArray(step.tool_calls)) return;
  for (let i = 0; i < step.tool_calls.length; i += 1) {
    const call = toChildToolCall(step.tool_calls[i] ?? {}, stepIdx, i);
    acc.toolCalls.push(call);
    acc.pendingFifo.push(call);
  }
}

function applyPlannerStep(step: RawAgyStep, stepIdx: number, acc: ParseAcc): void {
  acc.model = readStr(step.model) ?? acc.model;
  const thought = readStr(step.thinking) ?? readStr(step.thought);
  if (thought) acc.thinkingParts.push(thought);
  appendPlannerTools(step, stepIdx, acc);
  const output = readStr(step.content) ?? readStr(step.response);
  if (!output) return;
  acc.finalOutput = capText(output, MAX_FINAL_OUTPUT_CHARS);
  acc.lastOutcomeError = false;
}

function resolveGenericOutput(step: RawAgyStep): { isError: boolean; text: string } {
  const errStr = readStr(step.error) ?? '';
  const isError = step.status === 'ERROR' || errStr.length > 0;
  const body = typeof step.content === 'string' && step.content ? parseGenericOutput(step.content).body : '';
  const text = body && errStr ? `${body}\n${errStr}` : body || errStr;
  return { isError, text };
}

function applyGenericStep(step: RawAgyStep, acc: ParseAcc): void {
  const { isError, text } = resolveGenericOutput(step);
  const target = acc.pendingFifo.shift();
  if (!isError && isRunningBgGenericStep(step)) {
    recordRunningBgTask(acc.bgTasks, step, target, text, MAX_TOOL_OUTPUT_CHARS);
    return;
  }
  if (target) {
    target.status = isError ? 'failed' : 'completed';
    if (text) target.output = capText(text, MAX_TOOL_OUTPUT_CHARS);
  }
  if (isError) acc.lastOutcomeError = true;
}

function applyErrorStep(step: RawAgyStep, acc: ParseAcc): void {
  acc.lastOutcomeError = true;
  const errText = readStr(step.error) ?? readStr(step.content) ?? 'Tool execution error';
  const target = acc.pendingFifo.shift();
  if (!target) return;
  target.status = 'failed';
  target.output = capText(errText, MAX_TOOL_OUTPUT_CHARS);
}

function applyTranscriptStep(step: RawAgyStep, stepIdx: number, acc: ParseAcc): void {
  acc.stepCount += 1;
  const ts = readStr(step.created_at);
  if (ts) { acc.startedAt ??= ts; acc.completedAt = ts; }
  if (step.type === 'USER_INPUT' && !acc.prompt && typeof step.content === 'string' && step.content.trim()) {
    acc.prompt = extractCleanUserText(step.content);
  } else if (step.type === 'SYSTEM_MESSAGE') {
    const res = applyBgTaskSystemMessage(acc.bgTasks, step.content, MAX_TOOL_OUTPUT_CHARS);
    if (res.matched && res.failed) acc.lastOutcomeError = true;
  } else if (step.type === 'PLANNER_RESPONSE') applyPlannerStep(step, stepIdx, acc);
  else if (step.type === 'GENERIC') applyGenericStep(step, acc);
  else if (step.type === 'ERROR_MESSAGE') applyErrorStep(step, acc);
}

function hasCompletedSendMessageHandoff(toolCalls: readonly SubagentChildToolCall[]): boolean {
  let seenCompletedSend = false;
  for (const call of toolCalls) {
    const name = (call.toolName || call.canonicalName || '').trim().toLowerCase();
    if (name === 'send_message' && call.status === 'completed') seenCompletedSend = true;
    else if (seenCompletedSend && (call.status === 'pending' || call.status === 'running')) return false;
  }
  return seenCompletedSend;
}

function finalizeParsedTranscript(acc: ParseAcc, options?: { mtimeMs?: number; nowMs?: number; extraAllowedRoots?: readonly string[]; stateDir?: string }): ParsedAgyTranscript {
  const nowMs = options?.nowMs ?? Date.now();
  const ageMs = options?.mtimeMs !== undefined ? Math.max(0, nowMs - options.mtimeMs) : Number.POSITIVE_INFINITY;
  const hasActiveBgTasks = hasActiveBlockingBgTasks(acc.bgTasks);
  const isDone = !hasActiveBgTasks && acc.pendingFifo.length === 0 && (Boolean(acc.finalOutput) || hasCompletedSendMessageHandoff(acc.toolCalls));
  const isLikelyRunning = hasActiveBgTasks || (!isDone && ageMs <= RUNNING_MTIME_WINDOW_MS);
  const status: ParsedAgyTranscript['status'] = isLikelyRunning ? 'running' : acc.lastOutcomeError ? 'failed' : acc.stepCount > 0 ? 'completed' : 'pending';
  return omitUndefined({
    status,
    model: acc.model,
    startedAt: acc.startedAt,
    completedAt: acc.completedAt,
    durationMs: computeDurationMs(acc.startedAt, acc.completedAt),
    prompt: acc.prompt,
    thinking: acc.thinkingParts.join('\n\n').trim() || undefined,
    toolCalls: acc.toolCalls.slice(-MAX_TOOL_CALLS),
    finalOutput: acc.finalOutput,
    isLikelyRunning,
    activeBgTasks: inspectActiveBgTasks(acc.bgTasks.activeBgTasks, options),
  }) as ParsedAgyTranscript;
}

export function parseAgySubagentTranscriptJsonl(rawJsonl: string, options?: { mtimeMs?: number; nowMs?: number; extraAllowedRoots?: readonly string[]; stateDir?: string }): ParsedAgyTranscript {
  const acc: ParseAcc = { thinkingParts: [], toolCalls: [], pendingFifo: [], bgTasks: createBgTaskTracker(), lastOutcomeError: false, stepCount: 0 };
  const lines = rawJsonl.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    try { applyTranscriptStep(JSON.parse(trimmed) as RawAgyStep, i, acc); } catch { /* ignore */ }
  }
  return finalizeParsedTranscript(acc, options);
}

function listRecentBrainDirs(rootDir: string, realRoot: string, limit = MAX_PARENT_SCAN_DIRS): Array<{ dir: string; id: string; mtimeMs: number }> {
  const brainDir = path.join(rootDir, 'brain');
  if (!isInsideRoot(realRoot, brainDir)) return [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return []; }
  const dirs: Array<{ dir: string; id: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSegment(entry.name)) continue;
    const full = path.join(brainDir, entry.name);
    if (!isInsideRoot(realRoot, full)) continue;
    try {
      const stat = fs.statSync(full);
      dirs.push({ dir: full, id: entry.name, mtimeMs: stat.mtimeMs });
    } catch { /* ignore */ }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dirs.slice(0, limit);
}

function matchFuzzyRole(roleLower: string, targetLower: string, typeLower: string): number {
  if (roleLower && (roleLower.includes(targetLower) || targetLower.includes(roleLower))) return 60;
  return typeLower === targetLower ? 40 : 0;
}

function matchTargetRole(role: string, targetRole: string, typeName: string, targetTag?: string, descTag?: string): number {
  if (role === targetRole) return 100;
  const roleLower = role.toLowerCase();
  const targetLower = targetRole.toLowerCase();
  if (roleLower === targetLower) return 90;
  if (targetTag && descTag === targetTag) return 80;
  return matchFuzzyRole(roleLower, targetLower, typeName.toLowerCase());
}

function scoreDescriptorRole(descRole: string | undefined, descType: string | undefined, input: AgySubagentLookupInput): number {
  const targetRole = input.roleLabel?.trim() ?? '';
  const role = descRole?.trim() ?? '';
  const targetTag = extractBracketTag(targetRole || input.promptSnippet);
  const descTag = extractBracketTag(role);
  if (!targetRole) return targetTag && descTag === targetTag ? 80 : 20;
  return matchTargetRole(role, targetRole, descType?.trim() ?? '', targetTag, descTag);
}

function readDescriptorCandidate(
  root: RootEntry, realRoot: string, filePath: string, input: AgySubagentLookupInput, startedAtMs?: number,
): DescriptorMatch | undefined {
  if (!isInsideRoot(realRoot, filePath)) return undefined;
  try {
    const stat = fs.statSync(filePath);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      conversationId?: string; subagentDescriptor?: { typeName?: string; role?: string };
    };
    const childId = readStr(parsed.conversationId);
    if (!childId || !isSafeSegment(childId)) return undefined;
    const baseScore = scoreDescriptorRole(parsed.subagentDescriptor?.role, parsed.subagentDescriptor?.typeName, input);
    if (baseScore === 0) return undefined;
    const diffMs = startedAtMs !== undefined ? Math.abs(stat.mtimeMs - startedAtMs) : Number.MAX_SAFE_INTEGER;
    const timeBonus = diffMs <= 30_000 ? 20 : diffMs <= 120_000 ? 10 : 0;
    return { rootDir: root.rootDir, realRoot, accountId: root.accountId, childConversationId: childId, score: baseScore + timeBonus, diffMs, mtimeMs: stat.mtimeMs };
  } catch { return undefined; }
}

function scanParentSubagentDescriptors(
  root: RootEntry, realRoot: string, parentDir: string, input: AgySubagentLookupInput, startedAtMs?: number,
): DescriptorMatch[] {
  const subDir = path.join(parentDir, '.system_generated', 'subagents');
  if (!isInsideRoot(realRoot, subDir)) return [];
  let files: fs.Dirent[];
  try { files = fs.readdirSync(subDir, { withFileTypes: true }); } catch { return []; }
  const out: DescriptorMatch[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const match = readDescriptorCandidate(root, realRoot, path.join(subDir, file.name), input, startedAtMs);
    if (match) out.push(match);
  }
  return out;
}

function resolveTranscriptPath(rootDir: string, realRoot: string, childId: string): string | undefined {
  if (!isSafeSegment(childId)) return undefined;
  const logsDir = path.join(rootDir, 'brain', childId, '.system_generated', 'logs');
  for (const file of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const full = path.join(logsDir, file);
    if (isInsideRoot(realRoot, full)) return full;
  }
  return undefined;
}

function findBestDescriptorMatch(roots: RootEntry[], input: AgySubagentLookupInput): DescriptorMatch | undefined {
  const parsedStart = input.startedAt ? Date.parse(input.startedAt) : Number.NaN;
  const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : undefined;
  const matches: DescriptorMatch[] = [];
  for (const root of roots) {
    let realRoot: string;
    try { realRoot = fs.realpathSync(root.rootDir); } catch { continue; }
    const parentDirs = input.parentExternalSessionId?.trim()
      ? [{ dir: path.join(root.rootDir, 'brain', input.parentExternalSessionId.trim()), id: input.parentExternalSessionId.trim(), mtimeMs: 0 }]
      : listRecentBrainDirs(root.rootDir, realRoot);
    for (const parent of parentDirs) {
      matches.push(...scanParentSubagentDescriptors(root, realRoot, parent.dir, input, startedAtMs));
    }
  }
  matches.sort((a, b) => b.score - a.score || a.diffMs - b.diffMs || b.mtimeMs - a.mtimeMs);
  return matches[0];
}

function transcriptHasPromptSnippet(tailText: string, snippet: string): boolean {
  for (const line of tailText.split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line) as RawAgyStep;
      if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
        if (normalizeText(step.content).toLowerCase().includes(snippet)) return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

function findMatchingBrainInRoot(
  root: RootEntry,
  snippet: string,
  parentId?: string,
): { root: RootEntry; realRoot: string; childId: string; transcriptPath: string } | undefined {
  let realRoot: string;
  try { realRoot = fs.realpathSync(root.rootDir); } catch { return undefined; }
  for (const dirEntry of listRecentBrainDirs(root.rootDir, realRoot)) {
    if (parentId && dirEntry.id === parentId) continue;
    const transcriptPath = resolveTranscriptPath(root.rootDir, realRoot, dirEntry.id);
    const tail = transcriptPath ? readBoundedTail(transcriptPath, realRoot) : undefined;
    if (transcriptPath && tail && transcriptHasPromptSnippet(tail.text, snippet)) {
      return { root, realRoot, childId: dirEntry.id, transcriptPath };
    }
  }
  return undefined;
}

function findTranscriptByPromptFallback(roots: RootEntry[], input: AgySubagentLookupInput) {
  const snippet = normalizeText(input.promptSnippet ?? '').slice(0, 80).toLowerCase();
  if (!snippet) return undefined;
  const parentId = readStr(input.parentExternalSessionId);
  for (const root of roots) {
    const hit = findMatchingBrainInRoot(root, snippet, parentId);
    if (hit) return hit;
  }
  return undefined;
}

function buildSnapshotFromTail(
  transcriptPath: string,
  realRoot: string,
  childConversationId: string,
  accountId?: string,
): AgySubagentSessionSnapshot | undefined {
  const tail = readBoundedTail(transcriptPath, realRoot);
  if (!tail) return undefined;
  const parsed = parseAgySubagentTranscriptJsonl(tail.text, { mtimeMs: tail.mtimeMs, extraAllowedRoots: [realRoot] });
  return { available: true, childConversationId, ...(accountId ? { accountId } : {}), ...parsed };
}

function emptySnapshot(reason: string): AgySubagentSessionSnapshot {
  return { available: false, reason, status: 'pending', toolCalls: [], isLikelyRunning: false };
}

export function resolveAgySubagentSession(input: AgySubagentLookupInput): AgySubagentSessionSnapshot {
  if (!isSafeSegment(input.parentExternalSessionId) || !isSafeSegment(input.agyAccountId)) {
    return emptySnapshot('Invalid session or account identifier');
  }
  const roots = resolveCandidateAgyRoots(input);
  if (roots.length === 0) return emptySnapshot('No Antigravity CLI brain roots found');
  const descriptor = findBestDescriptorMatch(roots, input);
  if (descriptor) {
    const tPath = resolveTranscriptPath(descriptor.rootDir, descriptor.realRoot, descriptor.childConversationId);
    const snap = tPath ? buildSnapshotFromTail(tPath, descriptor.realRoot, descriptor.childConversationId, descriptor.accountId) : undefined;
    if (snap) return snap;
  }
  const fallback = findTranscriptByPromptFallback(roots, input);
  if (fallback) {
    const snap = buildSnapshotFromTail(fallback.transcriptPath, fallback.realRoot, fallback.childId, fallback.root.accountId);
    if (snap) return snap;
  }
  return emptySnapshot('AGY subagent transcript not found');
}
