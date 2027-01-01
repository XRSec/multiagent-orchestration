/**
 * Purpose: Safe MCP JSON argument parsing with 64-bit integer preservation and double-quoted key unwrapping.
 * Context: Prevents precision loss on large integer JSON tokens and unwraps AGY-emitted quoted object keys in tools/call arguments.
 * Exports/Usage: Export parseJsonWithSafe64BitInts, unwrapQuotedArgumentKeys, normalizeMcpToolArguments, isRawJsonValue.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS, JSON.parse reviver context.source, JSON.rawJSON).
 */

const SAFE_INT_LITERAL_RE = /^-?\d+$/;
const BLOCKED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isRawJsonValue(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const jsonApi = JSON as unknown as { isRawJSON?: (v: unknown) => boolean };
  return typeof jsonApi.isRawJSON === 'function' && jsonApi.isRawJSON(value);
}

function toRawJsonToken(source: string): unknown {
  const jsonApi = JSON as unknown as { rawJSON?: (src: string) => unknown };
  return typeof jsonApi.rawJSON === 'function' ? jsonApi.rawJSON(source) : source;
}

export function parseJsonWithSafe64BitInts(rawText: string): unknown {
  return JSON.parse(rawText, (_key, value, context?: { source?: string }) => {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      typeof context?.source === 'string' &&
      SAFE_INT_LITERAL_RE.test(context.source)
    ) {
      return toRawJsonToken(context.source);
    }
    return value;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isRawJsonValue(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unwrapQuotedKey(key: string): string {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return key;
  try {
    const parsed: unknown = JSON.parse(key);
    return typeof parsed === 'string' ? parsed : key;
  } catch {
    return key;
  }
}

function defineSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (BLOCKED_OBJECT_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function unwrapValueRecursive(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((item) => unwrapValueRecursive(item, seen));
  }
  if (!isPlainRecord(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);

  const out: Record<string, unknown> = {};
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const nextVal = unwrapValueRecursive(rawVal, seen);
    const unwrappedKey = unwrapQuotedKey(rawKey);
    const hasCollision =
      unwrappedKey !== rawKey &&
      (Object.hasOwn(value, unwrappedKey) || Object.hasOwn(out, unwrappedKey));
    const targetKey = hasCollision ? rawKey : unwrappedKey;
    defineSafeProp(out, targetKey, nextVal);
  }
  return out;
}

export function unwrapQuotedArgumentKeys<T>(value: T): T {
  return unwrapValueRecursive(value, new WeakSet<object>()) as T;
}

export function normalizeMcpToolArguments(rawArgs: unknown): Record<string, unknown> {
  if (!isPlainRecord(rawArgs)) return {};
  return unwrapQuotedArgumentKeys(rawArgs);
}
