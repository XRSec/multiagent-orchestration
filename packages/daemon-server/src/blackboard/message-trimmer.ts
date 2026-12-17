/**
 * Purpose: Deterministic 0ms pre-trimmer normalizing oversized turns before companion distillation.
 * Context: Collapses fenced code/log blocks and applies tail-weighted sampling while preserving final delivery headings and raw_message_id.
 * Exports/Usage: Export DISTILL_TRIM_* constants, TrimmedDistillMessage, and trimMessageForDistiller.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import { dt } from '../i18n/index.ts';

export const DISTILL_TRIM_PASS_THROUGH_CHARS = 2_400;
export const DISTILL_TRIM_HEAD_CHARS = 300;
export const DISTILL_TRIM_MID_CHARS = 0;
export const DISTILL_TRIM_TAIL_CHARS = 1_800;
export const DISTILL_TRIM_MIN_LOG_RUN_LINES = 8;

export interface TrimmedDistillMessage {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalChars: number;
  readonly collapsedBlocks: number;
}

const FENCED_CODE_BLOCK_RE = /```[^\n]*\r?\n[\s\S]*?```/g;
const STACK_LINE_RE = /^\s+(?:at\s+.+|File\s+".+",\s+line\s+\d+|Caused by:|Traceback\b|\.\.\.\s+\d+\s+more)/;
const TIMESTAMP_LOG_RE = /^(?:\[?\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}(?:\.\d+)?|\[?(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]?[\s:\]])/i;
const STRUCTURED_LOG_RE = /^(?:\s*\{.*"(?:level|timestamp|msg|error|stack)"\s*:|npm\s+(?:ERR!|warn)|[+-]{3}\s+(?:a|b)\/|@@\s+-\d+)/;
const OMITTED_MARKER_RE = /^\[code\/log omitted: \d+ lines, \d+ chars\]$/;

function formatOmittedBlock(linesCount: number, charsCount: number): string {
  return `[code/log omitted: ${linesCount} lines, ${charsCount} chars]`;
}

function isLogOrStackLine(line: string): boolean {
  if (!line || OMITTED_MARKER_RE.test(line.trim())) return false;
  return STACK_LINE_RE.test(line) || TIMESTAMP_LOG_RE.test(line) || STRUCTURED_LOG_RE.test(line);
}

function collapseFencedCodeBlocks(input: string): { text: string; count: number } {
  let count = 0;
  const text = input.replace(FENCED_CODE_BLOCK_RE, (block) => {
    count += 1;
    const lineCount = block.split(/\r?\n/).length;
    return formatOmittedBlock(lineCount, block.length);
  });
  return { text, count };
}

function flushLogRun(run: readonly string[], out: string[]): number {
  if (run.length >= DISTILL_TRIM_MIN_LOG_RUN_LINES) {
    const chars = run.join('\n').length;
    out.push(formatOmittedBlock(run.length, chars));
    return 1;
  }
  for (const item of run) out.push(item);
  return 0;
}

function collapseLogRuns(input: string): { text: string; count: number } {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let run: string[] = [];
  let count = 0;

  for (const line of lines) {
    if (isLogOrStackLine(line)) {
      run.push(line);
    } else if (run.length > 0) {
      count += flushLogRun(run, out);
      run = [];
      out.push(line);
    } else {
      out.push(line);
    }
  }
  if (run.length > 0) {
    count += flushLogRun(run, out);
  }
  return { text: out.join('\n'), count };
}

function buildTruncationNotice(originalChars: number, rawMessageId?: string | null): string {
  if (rawMessageId) {
    return dt('blackboard.truncationNoticeWithId', { originalChars, rawMessageId });
  }
  return dt('blackboard.truncationNotice', { originalChars });
}

const MARKDOWN_HEADING_RE = /^#{2,3}\s+[^\n]+/gm;
const MIN_HEADING_TAIL_CHARS = 360;

function extractTailWithHeadingPreservation(text: string): string {
  const rawStart = Math.max(DISTILL_TRIM_HEAD_CHARS, text.length - DISTILL_TRIM_TAIL_CHARS);
  const headings = [...text.matchAll(MARKDOWN_HEADING_RE)];
  const inTail = headings.find((m) => (m.index ?? 0) >= rawStart);
  if (inTail && inTail.index !== undefined && text.length - inTail.index >= MIN_HEADING_TAIL_CHARS) {
    return text.slice(inTail.index).trim();
  }
  const prior = [...headings].reverse().find((m) => {
    const idx = m.index ?? -1;
    return idx >= DISTILL_TRIM_HEAD_CHARS && idx < rawStart;
  });
  if (!prior) return text.slice(rawStart).trimStart();
  const headingLine = prior[0].trim();
  const remaining = Math.max(120, DISTILL_TRIM_TAIL_CHARS - headingLine.length - 5);
  return `${headingLine}\n...\n${text.slice(text.length - remaining).trimStart()}`;
}

function sampleHeadAndTail(text: string, originalChars: number, rawMessageId?: string | null): string {
  const head = text.slice(0, DISTILL_TRIM_HEAD_CHARS).trimEnd();
  const tail = extractTailWithHeadingPreservation(text);
  const notice = buildTruncationNotice(originalChars, rawMessageId);
  return `${head}\n${notice}\n${tail}`;
}

export function trimMessageForDistiller(
  content: string,
  rawMessageId?: string | null,
): TrimmedDistillMessage {
  const originalChars = content.length;
  const codeCollapsed = collapseFencedCodeBlocks(content);
  const logCollapsed = collapseLogRuns(codeCollapsed.text);
  const collapsedBlocks = codeCollapsed.count + logCollapsed.count;

  if (logCollapsed.text.length <= DISTILL_TRIM_PASS_THROUGH_CHARS) {
    return {
      text: logCollapsed.text,
      truncated: collapsedBlocks > 0,
      originalChars,
      collapsedBlocks,
    };
  }

  return {
    text: sampleHeadAndTail(logCollapsed.text, originalChars, rawMessageId),
    truncated: true,
    originalChars,
    collapsedBlocks,
  };
}
