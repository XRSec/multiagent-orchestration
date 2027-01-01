/**
 * Purpose: Streaming and stateless filters to strip leaked Antigravity <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE> notices.
 * Context: Prevents background task wakeup tags echoed into agent_message_chunk from leaking into assistant prose.
 * Exports/Usage: Export AgySystemMessageFilter and stripAgySystemMessages for agy-session-helpers.ts and agy-session-handle.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */

const OPEN_TAG = '<SYSTEM_MESSAGE>';
const CLOSE_TAG = '</SYSTEM_MESSAGE>';
const COMPLETE_TAG_RE = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g;

function findTrailingTagPrefixStart(text: string, pos: number, tag: string): number {
  const lastLt = text.lastIndexOf('<');
  if (lastLt < pos) return -1;
  const tail = text.slice(lastLt);
  return tail.length < tag.length && tag.startsWith(tail) ? lastLt : -1;
}

function consumeAdjacentNewline(text: string, pos: number, atStartOrAfterNewline: boolean): { nextPos: number; pendingSkip: boolean } {
  if (!atStartOrAfterNewline) return { nextPos: pos, pendingSkip: false };
  let idx = pos;
  while (idx < text.length && (text[idx] === '\r' || text[idx] === '\n')) idx += 1;
  return { nextPos: idx, pendingSkip: idx === text.length };
}

export function stripAgySystemMessages(text: string): string {
  if (!text.includes(OPEN_TAG)) return text;
  const filter = new AgySystemMessageFilter();
  return `${filter.push(text)}${filter.flush()}`;
}

export function hasCompleteAgySystemMessage(text: string): boolean {
  return COMPLETE_TAG_RE.test(text);
}

export class AgySystemMessageFilter {
  #inTag = false;
  #pending = '';
  #skipNewlinesAfterTag = false;
  #emittedAny = false;
  #lastEmittedChar = '';

  reset(): void {
    this.#inTag = false;
    this.#pending = '';
    this.#skipNewlinesAfterTag = false;
    this.#emittedAny = false;
    this.#lastEmittedChar = '';
  }

  push(chunk: string): string {
    if (!chunk && !this.#pending) return '';
    const input = this.#pending ? `${this.#pending}${chunk}` : chunk;
    this.#pending = '';
    let pos = 0;
    let out = '';

    while (pos < input.length) {
      if (this.#skipNewlinesAfterTag) {
        while (pos < input.length && (input[pos] === '\r' || input[pos] === '\n')) pos += 1;
        if (pos < input.length) this.#skipNewlinesAfterTag = false;
        else break;
      }

      if (!this.#inTag) {
        const openIdx = input.indexOf(OPEN_TAG, pos);
        if (openIdx !== -1) {
          const before = input.slice(pos, openIdx);
          if (before) {
            out += before;
            this.#emittedAny = true;
            this.#lastEmittedChar = before[before.length - 1] ?? '';
          }
          this.#inTag = true;
          pos = openIdx + OPEN_TAG.length;
          continue;
        }
        const prefixStart = findTrailingTagPrefixStart(input, pos, OPEN_TAG);
        if (prefixStart !== -1) {
          const safe = input.slice(pos, prefixStart);
          if (safe) {
            out += safe;
            this.#emittedAny = true;
            this.#lastEmittedChar = safe[safe.length - 1] ?? '';
          }
          this.#pending = input.slice(prefixStart);
          break;
        }
        const rest = input.slice(pos);
        out += rest;
        if (rest) {
          this.#emittedAny = true;
          this.#lastEmittedChar = rest[rest.length - 1] ?? '';
        }
        break;
      }

      const closeIdx = input.indexOf(CLOSE_TAG, pos);
      if (closeIdx !== -1) {
        this.#inTag = false;
        const afterClose = closeIdx + CLOSE_TAG.length;
        const allowNewlineTrim = !this.#emittedAny || this.#lastEmittedChar === '\n';
        const trimmed = consumeAdjacentNewline(input, afterClose, allowNewlineTrim);
        pos = trimmed.nextPos;
        this.#skipNewlinesAfterTag = trimmed.pendingSkip;
        continue;
      }
      const closePrefixStart = findTrailingTagPrefixStart(input, pos, CLOSE_TAG);
      if (closePrefixStart !== -1) this.#pending = input.slice(closePrefixStart);
      break;
    }

    return out;
  }

  flush(): string {
    if (this.#inTag) {
      this.reset();
      return '';
    }
    const trailing = this.#pending;
    this.reset();
    return trailing;
  }
}
