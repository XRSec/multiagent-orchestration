/**
 * Purpose: Zero-DOM Markdown tail parser for multi-question settled partner messages and option label/description splitting.
 * Context: Fixes single-question tail truncation by scanning all contiguous question+choice blocks backwards in chronological order.
 * Exports/Usage: Export splitOptionLabelDesc, extractTailMarkdownQuestions, and extractTailMarkdownQuestion alias.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), zero DOM/React dependencies, type-only import from ./askQuestionTimeline.ts.
 */
import type { StructuredAskOption, StructuredAskQuestion } from './askQuestionTimeline.ts';

interface ParsedChoice {
  readonly option: StructuredAskOption;
  readonly explicit: boolean;
  readonly indent: number;
  readonly markerNum?: number;
}

const REC_RE = /\(\s*recommended\s*\)|[（(]\s*推荐\s*[）)]/gi; // i18n-ignore
const CUE_RE = /[?？]|选择|请问|哪个|哪项|如何|怎么|偏好|方案|倾向|which|choose|select|prefer|option|pick|would you|do you/i; // i18n-ignore
const norm = (v: string): string => v.replace(/\s+/g, ' ').trim();

export function splitOptionLabelDesc(raw: string, explicitRec = false): StructuredAskOption | null {
  const recommended = explicitRec || REC_RE.test(raw);
  REC_RE.lastIndex = 0;
  const cleaned = norm(raw.replace(REC_RE, '').replace(/^\*\*|\*\*$/g, ''));
  if (!cleaned) return null;
  const sep = /\s+(?:–|-)\s+|\s*—\s*|:\s+|：\s*/.exec(cleaned);
  const label = norm((sep ? cleaned.slice(0, sep.index) : cleaned).replace(/\*\*/g, ''));
  const desc = sep ? norm(cleaned.slice(sep.index + sep[0].length)) : '';
  return { label: label || cleaned, ...(desc ? { description: desc } : {}), ...(recommended ? { recommended: true } : {}) };
}

function parseChoiceLine(line: string): ParsedChoice | null {
  const indent = /^\s*/.exec(line)?.[0].length ?? 0;
  const bracket = /^\s*(?:[-*+]\s+)?(?:\[\s*[xX ]?\s*\]\s*)?\[(\d{1,2})\]\s+(.+)$/.exec(line);
  if (bracket) {
    const option = splitOptionLabelDesc(bracket[2]);
    return option ? { option, explicit: true, indent } : null;
  }
  const checkbox = /^\s*[-*+]\s+\[\s*\]\s+(.+)$/.exec(line);
  if (checkbox) {
    const option = splitOptionLabelDesc(checkbox[1]);
    return option ? { option, explicit: true, indent } : null;
  }
  const alpha = /^\s*(?:[-*+]\s+)?([A-H])(?:\)\s+|）\s*)(.+)$/.exec(line);
  if (alpha) {
    const option = splitOptionLabelDesc(alpha[2]);
    return option ? { option, explicit: true, indent } : null;
  }
  const num = /^\s*(?:[-*+]\s+)?(\d{1,2})(?:[.)]\s+|、\s*)(.+)$/.exec(line);
  if (!num) return null;
  const option = splitOptionLabelDesc(num[2]);
  return option ? { option, explicit: false, indent, markerNum: Number(num[1]) } : null;
}

function cleanQuestionLine(raw: string): string {
  return norm(raw.replace(/^[#>\s]+/, '').replace(/\*\*/g, '').replace(/^[*_`]+/, '').replace(/[*_`]+$/, ''));
}

function isNumberedQuestionHeading(line: string, parsed: readonly ParsedChoice[], hit: ParsedChoice): boolean {
  if (parsed.length < 2 || hit.explicit) return false;
  const heading = cleanQuestionLine(line);
  if (!/[?？:：]$/.test(heading)) return false;
  if (/[?？]$/.test(heading)) return true;
  if (parsed.every((p) => p.explicit)) return true;
  return hit.indent < parsed[0].indent || parsed[0].markerNum === 1;
}

function skipTrailingCueLine(lines: readonly string[], startIdx: number): number {
  let idx = startIdx;
  while (idx >= 0 && !lines[idx].trim()) idx -= 1;
  if (idx < 1 || parseChoiceLine(lines[idx])) return idx;
  const tail = lines[idx].trim();
  if (tail.length > 60 || !/[?？:：]$/.test(tail)) return idx;
  let prev = idx - 1;
  while (prev >= 0 && !lines[prev].trim()) prev -= 1;
  return prev >= 0 && parseChoiceLine(lines[prev]) ? prev : idx;
}

function parseQuestionBlockAtTail(
  lines: readonly string[],
  endIdx: number,
): { question: StructuredAskQuestion; nextIdx: number } | null {
  let idx = endIdx;
  const parsed: ParsedChoice[] = [];
  for (; idx >= 0; idx -= 1) {
    const hit = parseChoiceLine(lines[idx]);
    if (!hit || isNumberedQuestionHeading(lines[idx], parsed, hit)) break;
    parsed.unshift(hit);
  }
  if (parsed.length < 2) return null;
  while (idx >= 0 && !lines[idx].trim()) idx -= 1;
  if (idx < 0) return null;
  const qLine = cleanQuestionLine(lines[idx]);
  if (!/[?？:：]$/.test(qLine)) return null;
  const allExplicit = parsed.every((p) => p.explicit);
  if (!allExplicit && (qLine.endsWith(':') || qLine.endsWith('：')) && !CUE_RE.test(qLine)) return null;
  return { question: { question: qLine, options: parsed.map((p) => p.option) }, nextIdx: idx - 1 };
}

export function extractTailMarkdownQuestions(content: string): StructuredAskQuestion[] | null {
  let inFence = false;
  const lines = content.split(/\r?\n/).map((l) => {
    if (/^\s*(?:```|~~~)/.test(l)) {
      inFence = !inFence;
      return '';
    }
    return inFence ? '' : l;
  });
  let idx = skipTrailingCueLine(lines, lines.length - 1);
  const blocks: StructuredAskQuestion[] = [];
  while (idx >= 0) {
    while (idx >= 0 && !lines[idx].trim()) idx -= 1;
    if (idx < 0) break;
    const block = parseQuestionBlockAtTail(lines, idx);
    if (!block) break;
    blocks.unshift(block.question);
    idx = block.nextIdx;
  }
  return blocks.length > 0 ? blocks : null;
}

export const extractTailMarkdownQuestion = extractTailMarkdownQuestions;
