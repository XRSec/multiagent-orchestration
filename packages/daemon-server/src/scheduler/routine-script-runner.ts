/**
 * Purpose: Deterministic shell script runner and alert-escalation evaluator for script-mode routines.
 * Context: Executes /bin/sh -lc commands with bounded output/timeout and only wakes partner LLMs on failure or alert match.
 * Exports/Usage: Export runRoutineScript, evaluateScriptEscalation, buildScriptAlertPrompt, and result types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:child_process, and ../contracts.ts.
 */
import { execFile } from 'node:child_process';
import type { RoutineRecord, RoutineScriptConfig } from '../contracts.ts';

export const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;
export const MAX_SCRIPT_TIMEOUT_MS = 300_000;
export const MAX_SCRIPT_OUTPUT_TAIL_CHARS = 2_000;
export const MAX_SCRIPT_BUFFER_BYTES = 512 * 1024;

export interface RunRoutineScriptInput {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RoutineScriptRunResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted?: boolean;
  readonly output: string;
  readonly outputTail: string;
}

export type ScriptEscalationReason = 'timeout' | 'non_zero_exit' | 'pattern_match';

export interface ScriptEscalationDecision {
  readonly shouldEscalate: boolean;
  readonly reason: ScriptEscalationReason | null;
}

function clampScriptTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return DEFAULT_SCRIPT_TIMEOUT_MS;
  }
  return Math.max(100, Math.min(MAX_SCRIPT_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout ?? '';
  const err = stderr ?? '';
  if (!out) return err;
  if (!err) return out;
  const sep = out.endsWith('\n') ? '' : '\n';
  return `${out}${sep}${err}`;
}

function sliceOutputTail(output: string, maxChars = MAX_SCRIPT_OUTPUT_TAIL_CHARS): string {
  if (output.length <= maxChars) return output;
  return output.slice(output.length - maxChars);
}

interface ExecErrorShape {
  readonly code?: unknown;
  readonly killed?: boolean;
  readonly signal?: string | null;
  readonly message?: string;
}

function parseExecFailure(err: unknown): { exitCode: number | null; timedOut: boolean; fallbackText: string } {
  const e = (err ?? {}) as ExecErrorShape;
  const timedOut = Boolean(e.killed && e.signal === 'SIGTERM');
  const exitCode = typeof e.code === 'number' ? e.code : null;
  const fallbackText = typeof e.message === 'string' ? e.message : String(err ?? 'Script execution failed');
  return { exitCode, timedOut, fallbackText };
}

export async function runRoutineScript(input: RunRoutineScriptInput): Promise<RoutineScriptRunResult> {
  if (input.signal?.aborted) {
    return { exitCode: null, timedOut: false, aborted: true, output: 'Routine aborted', outputTail: 'Routine aborted' };
  }
  const timeout = clampScriptTimeoutMs(input.timeoutMs);
  return new Promise<RoutineScriptRunResult>((resolve) => {
    execFile(
      '/bin/sh',
      ['-lc', input.command],
      { cwd: input.cwd, timeout, maxBuffer: MAX_SCRIPT_BUFFER_BYTES, encoding: 'utf8', signal: input.signal },
      (error, stdout, stderr) => {
        const rawCombined = combineOutput(stdout ?? '', stderr ?? '');
        if (!error) {
          resolve({ exitCode: 0, timedOut: false, output: rawCombined, outputTail: sliceOutputTail(rawCombined) });
          return;
        }
        const errName = (error as { name?: string }).name;
        if (input.signal?.aborted || errName === 'AbortError') {
          const output = rawCombined.length > 0 ? rawCombined : 'Routine aborted';
          resolve({ exitCode: null, timedOut: false, aborted: true, output, outputTail: sliceOutputTail(output) });
          return;
        }
        const parsed = parseExecFailure(error);
        const output = rawCombined.length > 0 ? rawCombined : parsed.fallbackText;
        resolve({ exitCode: parsed.exitCode, timedOut: parsed.timedOut, output, outputTail: sliceOutputTail(output) });
      },
    );
  });
}

function matchesEscalatePattern(output: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, 'i').test(output);
  } catch {
    return output.toLowerCase().includes(pattern.toLowerCase());
  }
}

export function evaluateScriptEscalation(input: {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
  readonly config: RoutineScriptConfig;
}): ScriptEscalationDecision {
  if (input.timedOut) {
    return { shouldEscalate: true, reason: 'timeout' };
  }
  const escalateOnNonZero = input.config.escalateOnNonZero !== false;
  if (escalateOnNonZero && input.exitCode !== 0) {
    return { shouldEscalate: true, reason: 'non_zero_exit' };
  }
  const pattern = input.config.escalatePattern?.trim();
  if (pattern && matchesEscalatePattern(input.output, pattern)) {
    return { shouldEscalate: true, reason: 'pattern_match' };
  }
  return { shouldEscalate: false, reason: null };
}

function escapeXmlAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sanitizeTagBody(value: string, tagName: string): string {
  return value.replaceAll(`</${tagName}>`, `&lt;/${tagName}&gt;`);
}

export function buildScriptAlertPrompt(
  routine: RoutineRecord,
  result: RoutineScriptRunResult,
  reason: ScriptEscalationReason,
): string {
  const exitLabel = result.exitCode === null ? 'timeout' : String(result.exitCode);
  const commandText = sanitizeTagBody(routine.scriptConfig?.command ?? '', 'command');
  const outputText = sanitizeTagBody(result.outputTail || '(no output)', 'output');
  const alertXml = [
    `<routine_script_alert routine="${escapeXmlAttr(routine.name)}" exitCode="${escapeXmlAttr(exitLabel)}" reason="${reason}">`,
    `<command>${commandText}</command>`,
    `<output>\n${outputText}\n</output>`,
    '</routine_script_alert>',
  ].join('\n');
  const instruction = routine.prompt.trim();
  return instruction.length > 0
    ? `${instruction}\n\n${alertXml}`
    : `Scheduled script routine "${routine.name}" triggered an alert. Inspect the output below and respond concisely.\n\n${alertXml}`;
}
