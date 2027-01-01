/**
 * Purpose: Isolated node:vm sandbox executor for restricted mbot_codemode JavaScript snippets.
 * Context: Strips host globals, blocks eval/Function/nested execution, suggests closest tools on typos, and attaches return-shape hints on TypeError.
 * Exports/Usage: Export executeCodemode, CodemodeSandboxOptions, and CodemodeExecutionResult.
 * Prerequisites: Node >= 22.18.0 (node:vm, erasableSyntaxOnly TS), ./input-guards.ts, and ./tool-schemas.ts.
 */
import vm from 'node:vm';
import { attachSchemaHintToError } from './input-guards.ts';
import { getCodemodeToolReturnHint } from './tool-schemas.ts';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const NESTED_CODEMODE_PATTERN = /\b(?:mbot_codemode|codemode)\s*\(/;
const TIMED_OUT_ERROR = '[CODEMODE_TIMED_OUT] codemode execution timed out';
const FORBIDDEN_NESTED_NAMES = new Set(['codemode', 'mbot_codemode']);
const IGNORED_PROXY_PROPS = new Set([
  'then',
  'toJSON',
  'valueOf',
  'toString',
  'inspect',
  'constructor',
  '__proto__',
  'prototype',
]);
const TOOLS_CALL_RE = /\btools\.([A-Za-z0-9_]+)\s*\(/g;
const TYPE_SHAPE_ERR_RE = /is not a function|is not iterable|Cannot read properties of|Cannot destructure/i;

const TEXT_CODING_INSTALL_SCRIPT = `(
  (encodeUtf8, encodeIntoUtf8, createDecoder) => {
    const rethrowInVm = (err) => {
      const msg = err && typeof err.message === 'string' ? err.message : String(err);
      const name = err && typeof err.name === 'string' ? err.name : 'Error';
      if (name === 'RangeError') throw new RangeError(msg);
      if (name === 'TypeError') throw new TypeError(msg);
      throw new Error(msg);
    };
    class TextEncoder {
      get encoding() { return 'utf-8'; }
      encode(input = '') {
        const bytes = encodeUtf8(input === undefined ? '' : String(input));
        const out = new Uint8Array(bytes.length);
        out.set(bytes);
        return out;
      }
      encodeInto(source, destination) {
        if (!(destination instanceof Uint8Array)) {
          throw new TypeError('The "destination" argument must be an instance of Uint8Array.');
        }
        try {
          const res = encodeIntoUtf8(source === undefined ? '' : String(source), destination);
          return { read: res.read, written: res.written };
        } catch (err) { rethrowInVm(err); }
      }
    }
    class TextDecoder {
      #inner;
      constructor(label, options) {
        try {
          this.#inner = createDecoder(label, options);
        } catch (err) { rethrowInVm(err); }
      }
      get encoding() { return this.#inner.encoding(); }
      get fatal() { return this.#inner.fatal(); }
      get ignoreBOM() { return this.#inner.ignoreBOM(); }
      decode(input, options) {
        try {
          return this.#inner.decode(input, options);
        } catch (err) { rethrowInVm(err); }
      }
    }
    return { TextEncoder, TextDecoder };
  }
)`;

function installTextCodingGlobals(context: vm.Context): void {
  const hostEncoder = new globalThis.TextEncoder();
  const installer = vm.runInContext(TEXT_CODING_INSTALL_SCRIPT, context) as (
    encodeUtf8: (input: string) => Uint8Array,
    encodeIntoUtf8: (source: string, destination: Uint8Array) => { read: number; written: number },
    createDecoder: (label?: string, options?: TextDecoderOptions) => {
      encoding: () => string;
      fatal: () => boolean;
      ignoreBOM: () => boolean;
      decode: (input?: AllowSharedBufferSource, decodeOptions?: TextDecodeOptions) => string;
    },
  ) => { TextEncoder: unknown; TextDecoder: unknown };
  const installed = installer(
    (input) => hostEncoder.encode(input),
    (source, destination) => hostEncoder.encodeInto(source, destination),
    (label, options) => {
      const decoder = new globalThis.TextDecoder(label, options);
      return {
        encoding: () => decoder.encoding,
        fatal: () => decoder.fatal,
        ignoreBOM: () => decoder.ignoreBOM,
        decode: (input, decodeOptions) => decoder.decode(input, decodeOptions),
      };
    },
  );
  context.TextEncoder = installed.TextEncoder;
  context.TextDecoder = installed.TextDecoder;
}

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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const curr = [i];
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
}

function scoreToolCandidate(unknownName: string, candidate: string): number {
  const q = unknownName.toLowerCase();
  const c = candidate.toLowerCase();
  if (c.includes(q) || q.includes(c)) return 0;
  const qTokens = new Set(q.split('_').filter(Boolean));
  const cTokens = c.split('_').filter(Boolean);
  const overlap = cTokens.filter((tok) => qTokens.has(tok)).length;
  const dist = editDistance(q, c);
  return Math.max(1, dist - overlap * 3);
}

function suggestClosestTools(unknownName: string, availableNames: readonly string[]): string[] {
  const maxDist = Math.max(5, Math.ceil(unknownName.length * 0.65));
  return availableNames
    .map((name) => ({ name, score: scoreToolCandidate(unknownName, name) }))
    .filter((entry) => entry.score <= maxDist)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((entry) => entry.name);
}

function createSafeToolsProxy(
  tools: Record<string, unknown>,
  isTimedOut: () => boolean,
): Record<string, unknown> {
  const safeTools: Record<string, unknown> = Object.create(null);
  const availableNames: string[] = [];
  for (const [key, val] of Object.entries(tools)) {
    if (FORBIDDEN_NESTED_NAMES.has(key)) continue;
    availableNames.push(key);
    if (typeof val === 'function') {
      const fn = val as (...args: unknown[]) => unknown;
      safeTools[key] = (...args: unknown[]): unknown => {
        if (isTimedOut()) throw new Error(TIMED_OUT_ERROR);
        try {
          const res = fn(...args);
          if (isPromiseLike(res)) {
            return Promise.resolve(res).catch((err: unknown) => {
              throw attachSchemaHintToError(key, err);
            });
          }
          return res;
        } catch (err) {
          throw attachSchemaHintToError(key, err);
        }
      };
    } else {
      safeTools[key] = val;
    }
  }
  for (const forbidden of FORBIDDEN_NESTED_NAMES) {
    Object.defineProperty(safeTools, forbidden, {
      value: () => {
        throw new Error('Nested codemode execution is forbidden');
      },
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  const frozenTools = Object.freeze(safeTools);
  return new Proxy(frozenTools, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string' || prop in target || IGNORED_PROXY_PROPS.has(prop)) {
        return Reflect.get(target, prop, receiver);
      }
      return () => {
        const matches = suggestClosestTools(prop, availableNames);
        const hint = matches.length > 0 ? ` Did you mean: ${matches.join(', ')}?` : '';
        throw new Error(
          `Unknown tool "tools.${prop}".${hint} Call tools.describe_tools() to list valid tools.* methods.`,
        );
      };
    },
  });
}

function attachReturnShapeHints(code: string, error: unknown, baseMessage: string): string {
  if (baseMessage.includes('Expected signature:') || baseMessage.includes('Tool return shapes:')) {
    return baseMessage;
  }
  const isTypeShapeErr =
    (error instanceof Error && error.name === 'TypeError') || TYPE_SHAPE_ERR_RE.test(baseMessage);
  if (!isTypeShapeErr) return baseMessage;
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const match of code.matchAll(TOOLS_CALL_RE)) {
    const name = match[1];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const shape = getCodemodeToolReturnHint(name);
    if (shape) hints.push(`- tools.${name}(...) -> ${shape}`);
    if (hints.length >= 3) break;
  }
  return hints.length > 0 ? `${baseMessage}\nTool return shapes:\n${hints.join('\n')}` : baseMessage;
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
    mbot_codemode: () => {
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

  const context = vm.createContext(sandboxGlobal, {
    name: 'mbot-codemode-sandbox',
    codeGeneration: { strings: false, wasm: false },
  });
  installTextCodingGlobals(context);
  return context;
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
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = attachReturnShapeHints(options.code, error, rawMessage);
    const { text: output, truncated } = truncateUtf8(
      logs.length > 0 ? `${logs.join('\n')}\nError: ${message}` : `Error: ${message}`,
      maxOutputBytes,
    );
    return { ok: false, output, logs, truncated, error: message };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
