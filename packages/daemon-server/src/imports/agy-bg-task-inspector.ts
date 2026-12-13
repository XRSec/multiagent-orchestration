/**
 * Purpose: Read-only bounded background-task log inspector for Antigravity subagent stall and interactive-prompt detection.
 * Context: Reads only the trailing 2 KB of task log files under verified allowed roots to detect silence stalls and CLI prompts.
 * Exports/Usage: Export DEFAULT_BG_TASK_STALL_THRESHOLD_MS, inspectBgTaskLog, inspectActiveBgTasks, resolveDefaultAllowedBgLogRoots, and diagnostic types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:os, node:path, node:url, ./agy-bg-task-tracker.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActiveBgTaskEntry, BgTaskKind } from './agy-bg-task-tracker.ts';

export const DEFAULT_BG_TASK_STALL_THRESHOLD_MS = 150_000;
const MAX_LOG_TAIL_BYTES = 2_048;
const MAX_TAIL_LINES = 6;
const MAX_LINE_CHARS = 240;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const INTERACTIVE_PROMPT_RE =
  /(?:\(y\/n\)|\[y\/n\]|\(yes\/no\)|\[yes\/no\]|press\s+enter|press\s+any\s+key|continue\?|overwrite\?|proceed\?|confirm\s*\(|enter\s+password|passphrase)/i;

export interface InspectBgTaskLogOptions {
  nowMs?: number; stallThresholdMs?: number; allowedRoots?: readonly string[]; stateDir?: string;
}

export interface BgTaskLogInspection {
  available: boolean; reason?: string; logFilePath: string; sizeBytes?: number; mtimeMs?: number;
  silentMs?: number; likelyStalled: boolean; likelyInteractivePrompt: boolean; tailLines: string[];
}

export interface ActiveBgTaskDiagnostic {
  taskId: string; kind: BgTaskKind; startedAt?: string; logFilePath?: string; sizeBytes?: number; mtimeMs?: number;
  silentMs?: number; likelyStalled: boolean; likelyInteractivePrompt: boolean; tailLines: string[];
}

function emptyInspection(logFilePath: string, reason: string): BgTaskLogInspection {
  return { available: false, reason, logFilePath, likelyStalled: false, likelyInteractivePrompt: false, tailLines: [] };
}

function toFsPath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  if (!trimmed.startsWith('file://')) return trimmed;
  try { return fileURLToPath(trimmed); } catch { return undefined; }
}

export function resolveDefaultAllowedBgLogRoots(stateDir?: string): string[] {
  const roots = [
    os.tmpdir(),
    path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    path.join(os.homedir(), '.mbot'),
    ...(stateDir?.trim() ? [stateDir.trim()] : []),
  ];
  return [...new Set(roots.map((dir) => path.resolve(dir)))];
}

function resolveRealOrSelf(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function isInsideAnyRoot(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => target === root || target.startsWith(`${root}${path.sep}`));
}

function resolveVerifiedLogPath(rawPath: string, options?: InspectBgTaskLogOptions): { realTarget?: string; error?: string } {
  const fsPath = toFsPath(rawPath);
  if (!fsPath || !path.isAbsolute(fsPath)) return { error: 'Invalid or non-absolute log path' };
  const rawRoots = options?.allowedRoots ?? resolveDefaultAllowedBgLogRoots(options?.stateDir);
  const resolvedRoots = rawRoots.map((r) => path.resolve(r));
  const realRoots = rawRoots.map((r) => resolveRealOrSelf(r));
  const resolvedTarget = path.resolve(fsPath);
  if (!isInsideAnyRoot(resolvedTarget, resolvedRoots) && !isInsideAnyRoot(resolvedTarget, realRoots)) {
    return { error: 'Path outside allowed log roots' };
  }
  let realTarget: string;
  try { realTarget = fs.realpathSync(resolvedTarget); } catch { return { error: 'Log file not found' }; }
  if (!isInsideAnyRoot(realTarget, realRoots)) return { error: 'Path outside allowed log roots' };
  return { realTarget };
}

function cleanTailLines(rawText: string): string[] {
  const lines = rawText.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '\n').split('\n')
    .map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  return lines.slice(-MAX_TAIL_LINES).map((line) => (line.length <= MAX_LINE_CHARS ? line : line.slice(-MAX_LINE_CHARS)));
}

function readTail2Kb(realPath: string): { text: string; mtimeMs: number; sizeBytes: number } | undefined {
  const fd = fs.openSync(realPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const readLen = Math.min(stat.size, MAX_LOG_TAIL_BYTES);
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
    return { text, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectBgTaskLog(logFilePath: string, options?: InspectBgTaskLogOptions): BgTaskLogInspection {
  const { realTarget, error } = resolveVerifiedLogPath(logFilePath, options);
  if (!realTarget) return emptyInspection(logFilePath, error ?? 'Invalid log path');
  try {
    const tail = readTail2Kb(realTarget);
    if (!tail) return emptyInspection(logFilePath, 'Not a regular log file');
    const silentMs = Math.max(0, (options?.nowMs ?? Date.now()) - tail.mtimeMs);
    const tailLines = cleanTailLines(tail.text);
    const lastLine = tailLines[tailLines.length - 1] ?? '';
    return {
      available: true, logFilePath: realTarget, sizeBytes: tail.sizeBytes, mtimeMs: tail.mtimeMs, silentMs,
      likelyStalled: silentMs >= (options?.stallThresholdMs ?? DEFAULT_BG_TASK_STALL_THRESHOLD_MS),
      likelyInteractivePrompt: INTERACTIVE_PROMPT_RE.test(lastLine), tailLines,
    };
  } catch { return emptyInspection(logFilePath, 'Failed to read log file'); }
}

function buildFallbackDiagnostic(entry: ActiveBgTaskEntry, nowMs: number, stallThresholdMs: number): ActiveBgTaskDiagnostic {
  const startedMs = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN;
  const silentMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : undefined;
  return {
    taskId: entry.taskId, kind: entry.kind,
    ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
    ...(entry.logFilePath ? { logFilePath: entry.logFilePath } : {}),
    ...(silentMs !== undefined ? { silentMs } : {}),
    likelyStalled: entry.kind === 'task' && silentMs !== undefined && silentMs >= stallThresholdMs,
    likelyInteractivePrompt: false, tailLines: [],
  };
}

function inspectSingleBgTask(
  entry: ActiveBgTaskEntry, nowMs: number, stallThresholdMs: number, allowedRoots: readonly string[],
): ActiveBgTaskDiagnostic {
  const probe = entry.logFilePath ? inspectBgTaskLog(entry.logFilePath, { nowMs, stallThresholdMs, allowedRoots }) : undefined;
  if (!probe?.available) return buildFallbackDiagnostic(entry, nowMs, stallThresholdMs);
  return {
    taskId: entry.taskId, kind: entry.kind, ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
    logFilePath: probe.logFilePath, sizeBytes: probe.sizeBytes, mtimeMs: probe.mtimeMs, silentMs: probe.silentMs,
    likelyStalled: entry.kind === 'task' ? probe.likelyStalled : false,
    likelyInteractivePrompt: probe.likelyInteractivePrompt, tailLines: probe.tailLines,
  };
}

export function inspectActiveBgTasks(
  activeBgTasks: ReadonlyMap<string, ActiveBgTaskEntry>,
  options?: InspectBgTaskLogOptions & { extraAllowedRoots?: readonly string[] },
): ActiveBgTaskDiagnostic[] | undefined {
  if (activeBgTasks.size === 0) return undefined;
  const nowMs = options?.nowMs ?? Date.now();
  const stallThresholdMs = options?.stallThresholdMs ?? DEFAULT_BG_TASK_STALL_THRESHOLD_MS;
  const extra = options?.extraAllowedRoots ?? [];
  const allowedRoots = options?.allowedRoots ?? [...resolveDefaultAllowedBgLogRoots(options?.stateDir), ...extra];
  const out = [...activeBgTasks.values()].map((entry) => inspectSingleBgTask(entry, nowMs, stallThresholdMs, allowedRoots));
  return out.length > 0 ? out : undefined;
}
