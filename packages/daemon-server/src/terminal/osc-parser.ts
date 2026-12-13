/**
 * Purpose: Stateful incremental OSC stream parser for terminal title (OSC 0/2), live CWD (OSC 7), and progress bar (OSC 9;4).
 * Context: Consumed by PtyManager on raw PTY chunks; handles cross-chunk BEL/ST splits with bounded 4096-byte buffer.
 * Exports/Usage: Export MAX_OSC_BUFFER_BYTES, OscParsedEvent, OscStreamParser, decodeOsc7CwdUri, parseOsc94Progress.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts-terminal.ts.
 */
import type { TerminalProgressKind, TerminalProgressState } from '../contracts-terminal.ts';

export const MAX_OSC_BUFFER_BYTES = 4096;
const MAX_TITLE_LENGTH = 80;

export type OscParsedEvent =
  | { readonly type: 'title'; readonly title: string }
  | { readonly type: 'cwd'; readonly cwd: string }
  | { readonly type: 'progress'; readonly progress: TerminalProgressState };

const PROGRESS_STATE_MAP: Readonly<Record<string, TerminalProgressKind>> = {
  '0': 'hidden',
  '1': 'normal',
  '2': 'error',
  '3': 'indeterminate',
  '4': 'paused',
};

export function decodeOsc7CwdUri(rawUri: string): string | null {
  const uri = rawUri.trim();
  if (!/^file:\/\//i.test(uri)) return null;
  const rest = uri.slice(7);
  const slashIdx = rest.indexOf('/');
  if (slashIdx === -1) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest.slice(slashIdx));
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0')) return null;
  if (/^\/[A-Za-z]:(?:\/|$)/.test(decoded)) {
    const winPath = decoded.slice(1);
    return winPath.length === 2 ? `${winPath}/` : winPath;
  }
  return decoded;
}

export function parseOsc94Progress(rawParams: string): TerminalProgressState | null {
  const parts = rawParams.split(';');
  const kind = PROGRESS_STATE_MAP[parts[0]?.trim() ?? ''];
  if (!kind) return null;
  if (kind === 'hidden' || kind === 'indeterminate') {
    return { state: kind, progress: null };
  }
  const rawValue = parts[1]?.trim() ?? '';
  if (!rawValue) {
    return { state: kind, progress: kind === 'normal' ? 0 : null };
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(rawValue)) return null;
  const num = Number(rawValue);
  if (!Number.isFinite(num)) return null;
  return { state: kind, progress: Math.max(0, Math.min(100, Math.round(num))) };
}

function parseOscPayload(payload: string): OscParsedEvent | null {
  if (payload.startsWith('0;') || payload.startsWith('2;')) {
    const title = payload.slice(2).trim();
    return title ? { type: 'title', title: title.slice(0, MAX_TITLE_LENGTH) } : null;
  }
  if (payload.startsWith('7;')) {
    const cwd = decodeOsc7CwdUri(payload.slice(2));
    return cwd ? { type: 'cwd', cwd } : null;
  }
  if (payload.startsWith('9;4;')) {
    const progress = parseOsc94Progress(payload.slice(4));
    return progress ? { type: 'progress', progress } : null;
  }
  return null;
}

type ParserMode = 'idle' | 'esc' | 'osc' | 'osc_esc';

export class OscStreamParser {
  #mode: ParserMode = 'idle';
  #buffer = '';
  #overflowed = false;

  reset(): void {
    this.#mode = 'idle';
    this.#buffer = '';
    this.#overflowed = false;
  }

  feed(chunk: string): OscParsedEvent[] {
    const events: OscParsedEvent[] = [];
    for (let i = 0; i < chunk.length; i += 1) {
      if (this.#mode === 'idle') {
        const escIdx = chunk.indexOf('\x1b', i);
        if (escIdx === -1) break;
        i = escIdx;
        this.#mode = 'esc';
        continue;
      }
      this.#stepChar(chunk[i], events);
    }
    return events;
  }

  #stepChar(ch: string, events: OscParsedEvent[]): void {
    if (this.#mode === 'esc') {
      if (ch === ']') { this.#enterOsc(); return; }
      this.#mode = ch === '\x1b' ? 'esc' : 'idle';
      return;
    }
    if (this.#mode === 'osc_esc') {
      if (ch === '\\') { this.#emitAndReset(events); return; }
      if (ch === ']') { this.#enterOsc(); return; }
      this.reset();
      if (ch === '\x1b') this.#mode = 'esc';
      return;
    }
    this.#stepOscBody(ch, events);
  }

  #stepOscBody(ch: string, events: OscParsedEvent[]): void {
    if (ch === '\x07') { this.#emitAndReset(events); return; }
    if (ch === '\x1b') { this.#mode = 'osc_esc'; return; }
    if (ch === '\x18' || ch === '\x1a') { this.reset(); return; }
    if (this.#overflowed) return;
    if (this.#buffer.length + ch.length > MAX_OSC_BUFFER_BYTES) {
      this.#overflowed = true;
      this.#buffer = '';
      return;
    }
    this.#buffer += ch;
  }

  #enterOsc(): void {
    this.#mode = 'osc';
    this.#buffer = '';
    this.#overflowed = false;
  }

  #emitAndReset(events: OscParsedEvent[]): void {
    const payload = this.#buffer;
    const wasOverflowed = this.#overflowed;
    this.reset();
    if (wasOverflowed || !payload) return;
    const ev = parseOscPayload(payload);
    if (ev) events.push(ev);
  }
}
