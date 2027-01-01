/**
 * Purpose: Strict LF/CRLF-only stream and text line splitter immune to U+2028/U+2029 line separators.
 * Context: Prevents Node 24 node:readline from breaking NDJSON/JSONL frames when U+2028 or U+2029 appears inside JSON strings.
 * Exports/Usage: Export attachLfLineReader, splitLfLines, and LfLineReader for stdio transports and JSONL readers.
 * Prerequisites: Node >= 22.18.0 (node:string_decoder, erasableSyntaxOnly TS).
 */
import { StringDecoder } from 'node:string_decoder';

export interface LfLineReader {
  close(): void;
}

export function splitLfLines(text: string): string[] {
  return text.split(/\r?\n/);
}

export function attachLfLineReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onError?: (err: Error) => void,
): LfLineReader {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let closed = false;

  const emitLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    onLine(line);
  };

  const handleData = (chunk: Buffer | string) => {
    if (closed) return;
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const nextLine = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      emitLine(nextLine);
      if (closed) return;
      nlIdx = buffer.indexOf('\n');
    }
  };

  const handleEnd = () => {
    if (closed) return;
    buffer += decoder.end();
    if (buffer.length > 0) {
      const tail = buffer;
      buffer = '';
      emitLine(tail);
    }
  };

  const handleError = (err: unknown) => {
    if (closed) return;
    onError?.(err instanceof Error ? err : new Error(String(err)));
  };

  stream.on('data', handleData);
  stream.on('end', handleEnd);
  stream.on('error', handleError);

  return {
    close() {
      if (closed) return;
      closed = true;
      buffer = '';
      stream.off('data', handleData);
      stream.off('end', handleEnd);
      stream.off('error', handleError);
    },
  };
}
