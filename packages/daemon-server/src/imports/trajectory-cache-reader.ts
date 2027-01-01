/**
 * Purpose: On-demand raw CLI session trajectory reader with mtime/size-validated LRU cache and lightweight turn meta builders.
 * Context: Supports Phase 9 dedicated partner chats by keeping messages.meta lightweight (trajectoryRef + processSummary) while reading raw Claude/AGY logs on demand.
 * Exports/Usage: Export TrajectoryCacheReader, buildProcessSummary, buildCompletedTurnMeta, hasRawSessionOnDisk, and trajectory result types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./claude-source.ts, ./antigravity-source.ts, and ./antigravity-transcript.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessId, NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { ChatMessageRecord } from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import { discoverAntigravityVariantDirs } from './antigravity-source.ts';
import { parseAntigravityTranscript, resolveAntigravityTranscriptPath } from './antigravity-transcript.ts';
import { parseClaudeSession } from './claude-source.ts';
import { selectMatchedTurn } from './trajectory-turn-matcher.ts';
import {
  resolveImportSourceRoots,
  type ImportSourceRoots,
  type MessageTrajectoryMeta,
  type ParsedImportedMessage,
} from './types.ts';

export interface MessageProcessSummary {
  readonly filesRead: number;
  readonly commandsRun: number;
  readonly failedTools: number;
  readonly toolCount: number;
  readonly durationMs: number;
  readonly label: string;
}

export interface MessageTrajectoryRef {
  readonly harness: HarnessId;
  readonly externalSessionId: string;
  readonly turnId: string;
  readonly epochNo?: number;
  readonly cwd?: string;
  readonly agyAccountId?: string;
}

export interface SessionTrajectoryTurn {
  readonly turnId?: string;
  readonly createdAt: string;
  readonly userText?: string;
  readonly content: string;
  readonly trajectory?: MessageTrajectoryMeta;
}

export interface SessionTrajectoryReadResult {
  readonly available: boolean;
  readonly reason?: string;
  readonly harness: HarnessId;
  readonly externalSessionId: string;
  readonly cacheHit?: boolean;
  readonly turns: readonly SessionTrajectoryTurn[];
  readonly trajectory?: MessageTrajectoryMeta;
  readonly processSummary?: MessageProcessSummary;
}

export interface MessageTrajectoryReadResult extends SessionTrajectoryReadResult {
  readonly messageId?: string;
  readonly source?: 'inline' | 'raw_session';
}

export interface TrajectoryCacheReaderOptions {
  readonly maxEntries?: number;
  readonly roots?: ImportSourceRoots;
}

interface CachedSessionEntry {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly turns: readonly SessionTrajectoryTurn[];
}

interface ResolvedRawSessionFile {
  readonly filePath: string;
  readonly source: 'claude' | 'antigravity';
  readonly rootDir?: string;
}

const READ_TOOL_NAMES = new Set(['read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const COMMAND_TOOL_NAMES = new Set(['bash', 'run_command', 'execute_command']);

const SUBAGENT_TOOL_NAMES = new Set(['agent', 'task', 'invoke_subagent', 'spawn_agent']);
const CLAUDE_CLI_SUBAGENT_RE = /\bclaude\b.*(?:--agent\s+([\w-]+)|--system-prompt-file\s+(\S+))/;
const MAX_NON_SUBAGENT_OUTPUT_CHARS = 4096;

export function isSubagentToolCallLike(call: NormalizedToolCall): boolean {
  if (call.subagent !== undefined) return true;
  const lower = call.toolName.toLowerCase();
  if (SUBAGENT_TOOL_NAMES.has(lower)) return true;
  if (!COMMAND_TOOL_NAMES.has(lower)) return false;
  const cmd = call.arguments.command ?? call.arguments.CommandLine ?? call.arguments.cmd;
  return typeof cmd === 'string' && CLAUDE_CLI_SUBAGENT_RE.test(cmd);
}

function truncateNonSubagentOutput(output: unknown): unknown {
  if (output === undefined) return undefined;
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  if (text === undefined || text.length <= MAX_NON_SUBAGENT_OUTPUT_CHARS) return output;
  return `${text.slice(0, MAX_NON_SUBAGENT_OUTPUT_CHARS)}\n...[truncated]`;
}

function compactTrajectoryForTurnMeta(trajectory: MessageTrajectoryMeta): MessageTrajectoryMeta {
  return {
    ...trajectory,
    toolCalls: trajectory.toolCalls.map((call) =>
      isSubagentToolCallLike(call) || call.output === undefined
        ? call
        : { ...call, output: truncateNonSubagentOutput(call.output) },
    ),
  };
}

function isReadFileTool(call: NormalizedToolCall): boolean {
  return READ_TOOL_NAMES.has(call.toolName.toLowerCase());
}

function isCommandTool(call: NormalizedToolCall): boolean {
  return COMMAND_TOOL_NAMES.has(call.toolName.toLowerCase());
}

function hasErrorFlag(out: object): boolean {
  return ('is_error' in out && out.is_error === true) || ('isError' in out && out.isError === true);
}

function failedCall(call: NormalizedToolCall): boolean {
  if (call.status === 'failed' || call.subagent?.status === 'failed') return true;
  const out = call.output;
  if (out && typeof out === 'object') return hasErrorFlag(out);
  if (typeof out !== 'string' || !isSubagentToolCallLike(call)) return false;
  return /^(?:error:|invalid subagent|agent type .+ not found|unknown subagent|<tool_use_error>)/i.test(out.trim());
}

function countFailedCalls(calls: readonly NormalizedToolCall[]): number {
  return calls.reduce((sum, call) => sum + Number(failedCall(call)) + countFailedCalls(call.subagent?.toolCalls ?? []), 0);
}

function toolSummaryParts(filesRead: number, commandsRun: number, toolCount: number, failedTools: number, failed: boolean) {
  const parts: string[] = [];
  if (filesRead > 0) parts.push(dt('imports.process.filesRead', { count: filesRead }));
  if (commandsRun > 0) parts.push(dt('imports.process.commandsRun', { count: commandsRun }));
  if (parts.length === 0 && toolCount > 0) parts.push(dt('imports.process.toolCalls', { count: toolCount }));
  if (failedTools > 0) parts.push(dt('imports.process.failedTools', { count: failedTools }));
  else if (failed) parts.push(dt('imports.process.failed'));
  return parts;
}

export function buildProcessSummary(trajectory: MessageTrajectoryMeta | undefined): MessageProcessSummary {
  const { toolCalls = [], durationMs = 0, status } = trajectory ?? {};
  let filesRead = 0;
  let commandsRun = 0;
  const failedTools = countFailedCalls(toolCalls);
  for (const call of toolCalls) {
    if (isReadFileTool(call)) filesRead += 1;
    else if (isCommandTool(call)) commandsRun += 1;
  }
  const toolCount = toolCalls.length;
  const parts = toolSummaryParts(filesRead, commandsRun, toolCount, failedTools, status === 'failed');
  if (parts.length === 0) {
    parts.push(durationMs > 0 ? dt('imports.process.duration', { seconds: (durationMs / 1000).toFixed(1) }) : dt('imports.process.completed'));
  }
  return {
    filesRead,
    commandsRun,
    failedTools,
    toolCount,
    durationMs,
    label: parts.join(' · '),
  };
}

function findClaudeSessionFile(claudeProjectsDir: string, externalSessionId: string): string | undefined {
  if (!fs.existsSync(claudeProjectsDir)) return undefined;
  const exactName = `${externalSessionId}.jsonl`;
  const lowerName = exactName.toLowerCase();
  for (const projectEntry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    if (projectEntry.name === 'subagents' || projectEntry.name === 'tool-results') continue;
    const projectDir = path.join(claudeProjectsDir, projectEntry.name);
    const exactPath = path.join(projectDir, exactName);
    if (fs.existsSync(exactPath)) return exactPath;
    for (const fileEntry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (fileEntry.isFile() && fileEntry.name.toLowerCase() === lowerName) {
        return path.join(projectDir, fileEntry.name);
      }
    }
  }
  return undefined;
}

function findAntigravitySessionFile(
  roots: ReturnType<typeof resolveImportSourceRoots>,
  externalSessionId: string,
): { filePath: string; rootDir: string } | undefined {
  let best: { filePath: string; rootDir: string; mtimeMs: number } | undefined;
  for (const rootDir of discoverAntigravityVariantDirs(roots)) {
    const candidatePath = resolveAntigravityTranscriptPath(rootDir, externalSessionId);
    if (!candidatePath) continue;
    try {
      const mtimeMs = fs.statSync(candidatePath).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) {
        best = { filePath: candidatePath, rootDir, mtimeMs };
      }
    } catch {
      // Ignore vanished transcript file during lookup.
    }
  }
  return best ? { filePath: best.filePath, rootDir: best.rootDir } : undefined;
}

export function resolveRawSessionFilePath(
  harness: HarnessId,
  externalSessionId: string,
  roots?: ImportSourceRoots,
): ResolvedRawSessionFile | undefined {
  const trimmed = externalSessionId.trim();
  if (!trimmed) return undefined;
  const resolvedRoots = resolveImportSourceRoots(roots);
  if (harness === 'claude-code') {
    const dirs = resolvedRoots.stateDir
      ? [path.join(resolvedRoots.stateDir, 'engines', 'claude', 'home', 'projects'), resolvedRoots.claudeProjectsDir]
      : [resolvedRoots.claudeProjectsDir];
    for (const dir of dirs) {
      const filePath = findClaudeSessionFile(dir, trimmed);
      if (filePath) return { filePath, source: 'claude' };
    }
    return undefined;
  }
  const agy = findAntigravitySessionFile(resolvedRoots, trimmed);
  return agy ? { filePath: agy.filePath, source: 'antigravity', rootDir: agy.rootDir } : undefined;
}

export function hasRawSessionOnDisk(
  harness: HarnessId,
  externalSessionId: string,
  roots?: ImportSourceRoots,
): boolean {
  return resolveRawSessionFilePath(harness, externalSessionId, roots) !== undefined;
}

function readActiveEpochNo(
  store: { db?: Pick<DatabaseSync, 'prepare'> },
  conversationId: string,
  partnerId: string,
): number | undefined {
  try {
    const row = store.db
      ?.prepare(
        `SELECT epoch_no FROM session_epochs
         WHERE conversation_id = ? AND partner_id = ? AND status = 'active'
         ORDER BY epoch_no DESC LIMIT 1`,
      )
      .get(conversationId, partnerId) as { epoch_no?: unknown } | undefined;
    return typeof row?.epoch_no === 'number' ? row.epoch_no : undefined;
  } catch {
    return undefined;
  }
}

function resolveEmbeddedTrajectory(input: Parameters<typeof buildCompletedTurnMeta>[0], externalSessionId: string) {
  const hasSubagent = Boolean(input.trajectory?.toolCalls?.some((c) => isSubagentToolCallLike(c)));
  const rawOnDisk = hasRawSessionOnDisk(input.harness, externalSessionId, input.roots);
  const segments = input.trajectory?.segments ?? [];
  const textRounds = segments.filter((s) => s.kind === 'text' && s.text.trim().length > 0 && s.text.trim() !== 'NO_REPLY').length;
  const toolRounds = segments.filter((s) => s.kind === 'tools').length;
  const hasRichSegments = textRounds > 1 || toolRounds > 1;
  const hasToolSummaries = Boolean(input.trajectory?.toolCalls?.some((c) => Boolean(c.summary?.trim())));
  const omitEmbeddedTrajectory = !hasSubagent && !hasRichSegments && !hasToolSummaries && rawOnDisk;
  return !omitEmbeddedTrajectory && input.trajectory ? compactTrajectoryForTurnMeta(input.trajectory) : undefined;
}

export function buildCompletedTurnMeta(input: {
  store: {
    getConversation?: (conversationId: string) => { cwd?: string; dedicatedPartnerId?: string | null } | undefined;
    db?: Pick<DatabaseSync, 'prepare'>;
  };
  conversationId: string;
  partnerId: string;
  harness: HarnessId;
  externalSessionId?: string;
  turnId: string;
  trajectory: MessageTrajectoryMeta | undefined;
  agyAccountId?: string;
  roots?: ImportSourceRoots;
}): Record<string, unknown> {
  const processSummary = buildProcessSummary(input.trajectory);
  if (!input.externalSessionId) {
    return {
      processSummary,
      ...(input.trajectory ? { trajectory: input.trajectory } : {}),
    };
  }
  const conversation = input.store.getConversation?.(input.conversationId);
  const epochNo = readActiveEpochNo(input.store, input.conversationId, input.partnerId);
  const trajectoryRef: MessageTrajectoryRef = {
    harness: input.harness,
    externalSessionId: input.externalSessionId,
    turnId: input.turnId,
    ...(epochNo !== undefined ? { epochNo } : {}),
    ...(conversation?.cwd ? { cwd: conversation.cwd } : {}),
    ...(input.agyAccountId ? { agyAccountId: input.agyAccountId } : {}),
  };
  const embeddedTrajectory = resolveEmbeddedTrajectory(input, input.externalSessionId);
  return {
    processSummary,
    trajectoryRef,
    ...(embeddedTrajectory ? { trajectory: embeddedTrajectory } : {}),
  };
}

function pairMessagesIntoTurns(messages: readonly ParsedImportedMessage[]): SessionTrajectoryTurn[] {
  const turns: SessionTrajectoryTurn[] = [];
  let pendingUserText: string | undefined;
  for (const msg of messages) {
    if (msg.senderKind === 'user') {
      pendingUserText = pendingUserText ? `${pendingUserText}\n\n${msg.content}` : msg.content;
      continue;
    }
    turns.push({
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
      createdAt: msg.createdAt,
      ...(pendingUserText ? { userText: pendingUserText } : {}),
      content: msg.content,
      ...(msg.meta?.trajectory ? { trajectory: msg.meta.trajectory } : {}),
    });
    pendingUserText = undefined;
  }
  return turns;
}

function parseRawSessionTurns(
  resolved: ResolvedRawSessionFile,
  externalSessionId: string,
  mtimeMs: number,
): SessionTrajectoryTurn[] {
  if (resolved.source === 'claude') {
    const bundle = parseClaudeSession({
      filePath: resolved.filePath,
      summary: {
        source: 'claude',
        externalId: externalSessionId,
        title: externalSessionId,
        cwd: '',
        detectedAgent: null,
        model: null,
        stepCount: 0,
        updatedAt: new Date(mtimeMs).toISOString(),
        alreadyImported: false,
      },
    });
    return pairMessagesIntoTurns(bundle.messages);
  }
  const parsed = parseAntigravityTranscript({
    transcriptPath: resolved.filePath,
    rootDir: resolved.rootDir!,
    source: 'antigravity',
    externalId: externalSessionId,
    partnerId: 'default-agy',
    agentName: null,
  });
  return pairMessagesIntoTurns(parsed.messages);
}

function inlineResult(message: ChatMessageRecord, inlineTrajectory: MessageTrajectoryMeta,
  ref?: MessageTrajectoryRef, storedSummary?: MessageProcessSummary): MessageTrajectoryReadResult {
  return {
    available: true,
    source: 'inline',
    messageId: message.id,
    harness: ref?.harness ?? 'agy',
    externalSessionId: ref?.externalSessionId ?? '',
    turns: [{
      ...(message.turnId ? { turnId: message.turnId } : {}),
      createdAt: message.createdAt,
      content: message.content,
      trajectory: inlineTrajectory,
    }],
    trajectory: inlineTrajectory,
    processSummary: storedSummary ?? buildProcessSummary(inlineTrajectory),
  };
}

export class TrajectoryCacheReader {
  readonly #maxEntries: number;
  readonly #roots?: ImportSourceRoots;
  readonly #cache = new Map<string, CachedSessionEntry>();

  constructor(options?: TrajectoryCacheReaderOptions) {
    this.#maxEntries = Math.max(1, options?.maxEntries ?? 64);
    this.#roots = options?.roots;
  }

  get size(): number {
    return this.#cache.size;
  }

  clear(): void {
    this.#cache.clear();
  }

  readSessionTrajectory(input: {
    harness: HarnessId;
    externalSessionId: string;
    turnId?: string;
    messageContent?: string;
  }): SessionTrajectoryReadResult {
    const resolved = resolveRawSessionFilePath(input.harness, input.externalSessionId, this.#roots);
    const cacheKey = `${input.harness}:${input.externalSessionId}`;
    if (!resolved) {
      this.#cache.delete(cacheKey);
      return {
        available: false,
        reason: 'raw_session_not_found',
        harness: input.harness,
        externalSessionId: input.externalSessionId,
        turns: [],
      };
    }
    const stat = fs.statSync(resolved.filePath);
    const cached = this.#cache.get(cacheKey);
    let turns: readonly SessionTrajectoryTurn[];
    let cacheHit = false;
    if (
      cached &&
      cached.filePath === resolved.filePath &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      this.#cache.delete(cacheKey);
      this.#cache.set(cacheKey, cached);
      turns = cached.turns;
      cacheHit = true;
    } else {
      turns = parseRawSessionTurns(resolved, input.externalSessionId, stat.mtimeMs);
      this.#setCacheEntry(cacheKey, { filePath: resolved.filePath, mtimeMs: stat.mtimeMs, size: stat.size, turns });
    }
    const matched = selectMatchedTurn(turns, input.turnId, input.messageContent);
    return {
      available: true,
      harness: input.harness,
      externalSessionId: input.externalSessionId,
      cacheHit,
      turns,
      ...(matched?.trajectory
        ? { trajectory: matched.trajectory, processSummary: buildProcessSummary(matched.trajectory) }
        : {}),
    };
  }

  readMessageTrajectory(message: ChatMessageRecord): MessageTrajectoryReadResult {
    const meta = message.meta ?? {};
    const inlineTrajectory = meta.trajectory as MessageTrajectoryMeta | undefined;
    const ref = meta.trajectoryRef as MessageTrajectoryRef | undefined;
    const storedSummary = meta.processSummary as MessageProcessSummary | undefined;
    if (inlineTrajectory) return inlineResult(message, inlineTrajectory, ref, storedSummary);
    if (ref?.harness && ref.externalSessionId) {
      const res = this.readSessionTrajectory({
        harness: ref.harness,
        externalSessionId: ref.externalSessionId,
        turnId: ref.turnId ?? message.turnId,
        messageContent: message.content,
      });
      return {
        ...res,
        source: 'raw_session',
        messageId: message.id,
        ...(storedSummary && !res.processSummary ? { processSummary: storedSummary } : {}),
      };
    }
    return {
      available: false,
      reason: 'no_trajectory_recorded',
      messageId: message.id,
      harness: 'agy',
      externalSessionId: '',
      turns: [],
      ...(storedSummary ? { processSummary: storedSummary } : {}),
    };
  }

  #setCacheEntry(key: string, entry: CachedSessionEntry): void {
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    while (this.#cache.size > this.#maxEntries) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.#cache.delete(oldestKey);
    }
  }
}
