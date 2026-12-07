/**
 * Purpose: Deterministic 0ms pre-trimmer normalizing oversized turns before companion distillation.
 * Context: Collapses fenced code/log blocks and samples Head/Middle/Tail while preserving raw_message_id provenance.
 * Exports/Usage: Export DISTILL_TRIM_* constants, TrimmedDistillMessage, and trimMessageForDistiller.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */

export const DISTILL_TRIM_PASS_THROUGH_CHARS = 800;
export const DISTILL_TRIM_HEAD_CHARS = 250;
export const DISTILL_TRIM_MID_CHARS = 150;
export const DISTILL_TRIM_TAIL_CHARS = 250;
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
  const idPart = rawMessageId ? `, raw_message_id: ${rawMessageId}` : '';
  return `[部分内容已截断，原长 ${originalChars} 字符${idPart}，这是用户/伙伴消息]`;
}

function sampleHeadMidTail(text: string, originalChars: number, rawMessageId?: string | null): string {
  const head = text.slice(0, DISTILL_TRIM_HEAD_CHARS).trimEnd();
  const maxMidStart = Math.max(
    DISTILL_TRIM_HEAD_CHARS,
    text.length - DISTILL_TRIM_TAIL_CHARS - DISTILL_TRIM_MID_CHARS,
  );
  const rawMidStart = Math.floor((text.length - DISTILL_TRIM_MID_CHARS) / 2);
  const midStart = Math.min(maxMidStart, Math.max(DISTILL_TRIM_HEAD_CHARS, rawMidStart));
  const mid = text.slice(midStart, midStart + DISTILL_TRIM_MID_CHARS).trim();
  const tail = text.slice(text.length - DISTILL_TRIM_TAIL_CHARS).trimStart();
  const notice = buildTruncationNotice(originalChars, rawMessageId);
  return `${head}\n${notice}\n${mid}\n...\n${tail}`;
}

export function trimMessageForDistiller(
  content: string,
  rawMessageId?: string | null,
): TrimmedDistillMessage {
  const originalChars = content.length;
  if (originalChars <= DISTILL_TRIM_PASS_THROUGH_CHARS) {
    return { text: content, truncated: false, originalChars, collapsedBlocks: 0 };
  }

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
    text: sampleHeadMidTail(logCollapsed.text, originalChars, rawMessageId),
    truncated: true,
    originalChars,
    collapsedBlocks,
  };
}
