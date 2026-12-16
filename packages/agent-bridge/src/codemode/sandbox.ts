/**
 * Purpose: Isolated node:vm sandbox executor for restricted codemode JavaScript snippets.
 * Context: Strips host globals, blocks eval/Function/nested codemode, and enforces timeout and output byte caps.
 * Exports/Usage: Export executeCodemode, CodemodeSandboxOptions, and CodemodeExecutionResult.
 * Prerequisites: Node >= 22.18.0 (node:vm, erasableSyntaxOnly TS).
 */
import vm from 'node:vm';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const NESTED_CODEMODE_PATTERN = /\bcodemode\s*\(/;
const TIMED_OUT_ERROR = '[CODEMODE_TIMED_OUT] codemode execution timed out';

export interface CodemodeSandboxOptions {
  code: string;
  tools: Record<string, unknown>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface CodemodeExecutionResult {
  ok: boolean;
  output: string;
  logs: string[];
  result?: unknown;
  truncated: boolean;
  error?: string;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = '\n[TRUNCATED]';
  const keepBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const sliced = buf.subarray(0, keepBytes).toString('utf8');
  return { text: `${sliced}${suffix}`, truncated: true };
}

function formatSandboxValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function createSafeToolsProxy(
  tools: Record<string, unknown>,
  isTimedOut: () => boolean,
): Record<string, unknown> {
  const safeTools: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(tools)) {
    if (key === 'codemode') continue;
    if (typeof val === 'function') {
      const fn = val as (...args: unknown[]) => unknown;
      safeTools[key] = (...args: unknown[]): unknown => {
        if (isTimedOut()) throw new Error(TIMED_OUT_ERROR);
        return fn(...args);
      };
    } else {
      safeTools[key] = val;
    }
  }
  Object.defineProperty(safeTools, 'codemode', {
    value: () => {
      throw new Error('Nested codemode execution is forbidden');
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(safeTools);
}

function buildSandboxContext(
  tools: Record<string, unknown>,
  logs: string[],
  logByteTracker: { bytes: number; maxBytes: number },
  isTimedOut: () => boolean,
): vm.Context {
  const appendLog = (...args: unknown[]): void => {
    if (isTimedOut()) throw new Error(TIMED_OUT_ERROR);
    const line = args.map((arg) => formatSandboxValue(arg)).join(' ');
    const nextBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (logByteTracker.bytes < logByteTracker.maxBytes) {
      const remaining = logByteTracker.maxBytes - logByteTracker.bytes;
      const { text } = truncateUtf8(line, remaining);
      logs.push(text);
      logByteTracker.bytes += nextBytes;
    }
  };

  const sandboxGlobal: Record<string, unknown> = {
    console: Object.freeze({
      log: appendLog,
      info: appendLog,
      warn: appendLog,
      error: appendLog,
    }),
    tools: createSafeToolsProxy(tools, isTimedOut),
    codemode: () => {
      throw new Error('Nested codemode execution is forbidden');
    },
    process: undefined,
    require: undefined,
    fs: undefined,
    fetch: undefined,
    Buffer: undefined,
    eval: undefined,
    Function: undefined,
    global: undefined,
    globalThis: undefined,
    module: undefined,
    exports: undefined,
    __dirname: undefined,
    __filename: undefined,
    setTimeout: undefined,
    setInterval: undefined,
    setImmediate: undefined,
  };

  return vm.createContext(sandboxGlobal, {
    name: 'mbot-codemode-sandbox',
    codeGeneration: { strings: false, wasm: false },
  });
}

function formatExecutionOutput(
  logs: string[],
  result: unknown,
  maxOutputBytes: number,
): { output: string; truncated: boolean } {
  const parts: string[] = [];
  if (logs.length > 0) parts.push(logs.join('\n'));
  if (result !== undefined) parts.push(formatSandboxValue(result));
  const combined = parts.join('\n');
  const { text, truncated } = truncateUtf8(combined, maxOutputBytes);
  return { output: text, truncated };
}

export async function executeCodemode(
  options: CodemodeSandboxOptions,
): Promise<CodemodeExecutionResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (NESTED_CODEMODE_PATTERN.test(options.code)) {
    return {
      ok: false,
      output: 'Error: Nested codemode execution is forbidden',
      logs: [],
      truncated: false,
      error: 'Nested codemode execution is forbidden',
    };
  }

  const logs: string[] = [];
  let timedOut = false;
  const context = buildSandboxContext(options.tools, logs, { bytes: 0, maxBytes: maxOutputBytes }, () => timedOut);
  const wrappedCode = `(async () => {\n${options.code}\n})()`;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const executionPromise = Promise.resolve(
      vm.runInContext(wrappedCode, context, { timeout: timeoutMs }),
    );
    executionPromise.catch(() => undefined);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`codemode execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const result = await Promise.race([executionPromise, timeoutPromise]);
    const { output, truncated } = formatExecutionOutput(logs, result, maxOutputBytes);
    return { ok: true, output, logs, result, truncated };
  } catch (error) {
    if (error instanceof Error && /timed out/i.test(error.message)) {
      timedOut = true;
    }
    const message = error instanceof Error ? error.message : String(error);
    const { text: output, truncated } = truncateUtf8(
      logs.length > 0 ? `${logs.join('\n')}\nError: ${message}` : `Error: ${message}`,
      maxOutputBytes,
    );
    return { ok: false, output, logs, truncated, error: message };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
