/**
 * Purpose: Leading+trailing 5ms PTY output byte coalescer and UTF-8 boundary-safe 256 KiB replay ring buffer.
 * Context: Ensures 0ms keystroke echo latency while collapsing output bursts and preserving valid UTF-8 on reconnect replay.
 * Exports/Usage: Export TerminalOutputCoalescer and TerminalReplayBuffer from './output-coalescer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts-terminal.ts.
 */
import { MAX_INPUT_CHUNK_BYTES, TERMINAL_OUTPUT_COALESCE_MS, TERMINAL_REPLAY_BUFFER_BYTES } from '../contracts-terminal.ts';

export interface OutputCoalescerOptions {
  readonly onFlush: (chunk: Buffer) => void;
  readonly coalesceMs?: number;
  readonly maxPendingBytes?: number;
}

const MAX_ESCAPE_SKIP_BYTES = 256;

type AnsiScanState = 'text' | 'esc' | 'esc-nf' | 'csi' | 'osc' | 'osc-esc';

function toUtf8Buffer(data: Buffer | string): Buffer {
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
}

function skipUtf8Continuations(buf: Buffer, startOffset: number): number {
  let offset = startOffset;
  while (offset < buf.byteLength && (buf[offset] & 0b1100_0000) === 0b1000_0000) offset += 1;
  return offset;
}

function advanceEscState(byte: number): AnsiScanState {
  if (byte === 0x5b) return 'csi';
  if (byte === 0x5d) return 'osc';
  if (byte === 0x1b) return 'esc';
  if (byte >= 0x20 && byte <= 0x2f) return 'esc-nf';
  return 'text';
}

function advanceAnsiState(state: AnsiScanState, byte: number): AnsiScanState {
  if (state === 'text') return byte === 0x1b ? 'esc' : 'text';
  if (state === 'esc') return advanceEscState(byte);
  if (state === 'esc-nf') {
    if (byte === 0x1b) return 'esc';
    return byte >= 0x20 && byte <= 0x2f ? 'esc-nf' : 'text';
  }
  if (state === 'csi') {
    if (byte === 0x1b) return 'esc';
    if (byte >= 0x40 && byte <= 0x7e) return 'text';
    return byte >= 0x20 && byte <= 0x3f ? 'csi' : 'text';
  }
  if (state === 'osc') {
    if (byte === 0x07) return 'text';
    return byte === 0x1b ? 'osc-esc' : 'osc';
  }
  return byte === 0x5c ? 'text' : advanceEscState(byte);
}

function scanBufferAnsiState(
  buf: Buffer,
  start: number,
  end: number,
  initialState: AnsiScanState,
): AnsiScanState {
  let state = initialState;
  const limit = Math.min(end, buf.byteLength);
  for (let i = start; i < limit; i += 1) {
    state = advanceAnsiState(state, buf[i]);
  }
  return state;
}

function findEscapeRemainderLength(
  chunks: readonly Buffer[],
  initialState: AnsiScanState,
  maxLookahead: number,
): number {
  let state = initialState;
  let scanned = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.byteLength; i += 1) {
      if (scanned >= maxLookahead) return 0;
      state = advanceAnsiState(state, chunk[i]);
      scanned += 1;
      if (state === 'text') return scanned;
    }
  }
  return 0;
}

export class TerminalOutputCoalescer {
  readonly #onFlush: (chunk: Buffer) => void;
  readonly #coalesceMs: number;
  readonly #maxPendingBytes: number;
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #inWindow = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: OutputCoalescerOptions) {
    this.#onFlush = options.onFlush;
    this.#coalesceMs = options.coalesceMs ?? TERMINAL_OUTPUT_COALESCE_MS;
    this.#maxPendingBytes = options.maxPendingBytes ?? MAX_INPUT_CHUNK_BYTES;
  }

  push(data: Buffer | string): void {
    const buf = toUtf8Buffer(data);
    if (buf.byteLength === 0) return;
    if (!this.#inWindow && this.#pendingBytes === 0 && buf.byteLength < this.#maxPendingBytes) {
      this.#inWindow = true;
      this.#scheduleTimer();
      this.#onFlush(buf);
      return;
    }
    this.#pending.push(buf);
    this.#pendingBytes += buf.byteLength;
    if (this.#pendingBytes >= this.#maxPendingBytes) {
      this.#flushPending();
      this.#inWindow = true;
    }
    if (!this.#timer) { this.#inWindow = true; this.#scheduleTimer(); }
  }

  flushNow(): void {
    this.#clearTimer();
    this.#flushPending();
    this.#inWindow = false;
  }

  dispose(): void {
    this.#clearTimer();
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#inWindow = false;
  }

  #flushPending(): void {
    if (this.#pendingBytes === 0) return;
    const merged = this.#pending.length === 1 ? this.#pending[0] : Buffer.concat(this.#pending, this.#pendingBytes);
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#onFlush(merged);
  }

  #scheduleTimer(): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#pendingBytes > 0) {
        this.#flushPending();
        this.#inWindow = true;
        this.#scheduleTimer();
      } else { this.#inWindow = false; }
    }, this.#coalesceMs);
    this.#timer.unref();
  }

  #clearTimer(): void {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

export class TerminalReplayBuffer {
  readonly #maxBytes: number;
  #chunks: Buffer[] = [];
  #totalBytes = 0;

  constructor(maxBytes = TERMINAL_REPLAY_BUFFER_BYTES) { this.#maxBytes = Math.max(1, maxBytes); }
  get byteLength(): number { return this.#totalBytes; }

  append(data: Buffer | string): void {
    const buf = toUtf8Buffer(data);
    if (buf.byteLength === 0) return;
    this.#chunks.push(buf);
    this.#totalBytes += buf.byteLength;
    if (this.#totalBytes > this.#maxBytes) this.#trimToCapacity();
  }

  snapshot(): Buffer {
    if (this.#totalBytes === 0) return Buffer.alloc(0);
    return this.#chunks.length === 1 ? Buffer.from(this.#chunks[0]) : Buffer.concat(this.#chunks, this.#totalBytes);
  }

  clear(): void { this.#chunks = []; this.#totalBytes = 0; }

  #trimToCapacity(): void {
    let scanState: AnsiScanState = 'text';
    while (this.#chunks.length > 0 && this.#totalBytes - this.#chunks[0].byteLength >= this.#maxBytes) {
      const dropped = this.#chunks.shift()!;
      this.#totalBytes -= dropped.byteLength;
      scanState = scanBufferAnsiState(dropped, 0, dropped.byteLength, scanState);
    }
    if (this.#totalBytes > this.#maxBytes && this.#chunks.length > 0) {
      const excess = this.#totalBytes - this.#maxBytes;
      scanState = scanBufferAnsiState(this.#chunks[0], 0, excess, scanState);
      this.#dropHeadBytes(excess);
    }
    if (scanState !== 'text' && this.#chunks.length > 0) {
      const escapeTail = findEscapeRemainderLength(this.#chunks, scanState, MAX_ESCAPE_SKIP_BYTES);
      if (escapeTail > 0) this.#dropHeadBytes(escapeTail);
    }
    while (this.#chunks.length > 0 && skipUtf8Continuations(this.#chunks[0], 0) > 0) {
      this.#dropHeadBytes(skipUtf8Continuations(this.#chunks[0], 0));
    }
  }

  #dropHeadBytes(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.#chunks.length > 0) {
      const head = this.#chunks[0];
      if (remaining >= head.byteLength) {
        this.#chunks.shift();
        this.#totalBytes -= head.byteLength;
        remaining -= head.byteLength;
      } else {
        this.#chunks[0] = head.subarray(remaining);
        this.#totalBytes -= remaining;
        remaining = 0;
      }
    }
  }
}
