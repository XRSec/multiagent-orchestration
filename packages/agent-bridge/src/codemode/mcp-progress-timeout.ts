/**
 * Purpose: Renewable MCP call deadlines, progressToken/notifications/progress helpers, and codemode deadline tracking.
 * Context: Supports 10-minute MCP call timeouts with progress-driven renewal without loosening the 65s non-MCP script timeout.
 * Exports/Usage: Export DEFAULT_MCP_CALL_TIMEOUT_MS, createRenewableDeadline, attachProgressToken, extractMcpProgressNotification, and deadline hooks.
 * Prerequisites: Node >= 22.18.0 (node:async_hooks, erasableSyntaxOnly TS).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_MCP_CALL_TIMEOUT_MS = 600_000;
export const MAX_MCP_CALL_TIMEOUT_MS = 600_000;

export interface McpProgressInfo {
  progressToken?: string | number;
  progress?: number;
  total?: number;
  message?: string;
}

export type McpProgressCallback = (info: McpProgressInfo) => void;

export interface RenewableDeadline {
  renew(nextTimeoutMs?: number): void;
  clear(): void;
  isExpired(): boolean;
}

export interface McpDeadlineHooks {
  onCallStart(timeoutMs?: number): void;
  onProgress(timeoutMs?: number): void;
  onCallEnd(): void;
}

const mcpDeadlineStorage = new AsyncLocalStorage<McpDeadlineHooks>();

export function runWithMcpDeadlineHooks<T>(hooks: McpDeadlineHooks, fn: () => Promise<T>): Promise<T> {
  return mcpDeadlineStorage.run(hooks, fn);
}

export function getActiveMcpDeadlineHooks(): McpDeadlineHooks | undefined {
  return mcpDeadlineStorage.getStore();
}

export function resolveMcpCallTimeoutMs(explicitTimeoutMs: unknown, defaultTimeoutMs: number): number {
  if (explicitTimeoutMs === undefined) return defaultTimeoutMs;
  if (typeof explicitTimeoutMs !== 'number' || !Number.isFinite(explicitTimeoutMs) || explicitTimeoutMs <= 0) {
    throw new Error('call_mcp "timeoutMs" must be a positive finite number.');
  }
  return Math.trunc(explicitTimeoutMs);
}

export function createRenewableDeadline(options: {
  timeoutMs: number;
  onTimeout: () => void;
}): RenewableDeadline {
  let cleared = false;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (delayMs: number): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (cleared || expired) return;
    timer = setTimeout(() => {
      if (cleared || expired) return;
      expired = true;
      timer = undefined;
      options.onTimeout();
    }, delayMs);
    timer.unref?.();
  };

  arm(options.timeoutMs);

  return {
    renew(nextTimeoutMs?: number): void {
      if (cleared || expired) return;
      arm(nextTimeoutMs ?? options.timeoutMs);
    },
    clear(): void {
      cleared = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    isExpired(): boolean {
      return expired;
    },
  };
}

export function attachProgressToken(
  params: Record<string, unknown>,
  fallbackToken: string | number,
): { params: Record<string, unknown>; progressToken: string | number } {
  const existingMeta =
    params._meta !== null && typeof params._meta === 'object' && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const existingToken = existingMeta?.progressToken;
  if (typeof existingToken === 'string' || (typeof existingToken === 'number' && Number.isFinite(existingToken))) {
    return { params, progressToken: existingToken };
  }
  return {
    progressToken: fallbackToken,
    params: {
      ...params,
      _meta: {
        ...(existingMeta ?? {}),
        progressToken: fallbackToken,
      },
    },
  };
}

export function extractMcpProgressNotification(msg: Record<string, unknown>): McpProgressInfo | undefined {
  if (msg.method !== 'notifications/progress') return undefined;
  const params =
    msg.params !== null && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {};
  const rawToken = params.progressToken;
  const progressToken =
    typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken))
      ? rawToken
      : undefined;
  const progress = typeof params.progress === 'number' && Number.isFinite(params.progress) ? params.progress : undefined;
  const total = typeof params.total === 'number' && Number.isFinite(params.total) ? params.total : undefined;
  const message = typeof params.message === 'string' ? params.message : undefined;
  return {
    ...(progressToken !== undefined ? { progressToken } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

export interface RenewableCodemodeDeadlineOptions<T> {
  baseTimeoutMs: number;
  maxMcpTimeoutMs: number;
  tools: Record<string, unknown>;
  execute: (wrappedTools: Record<string, unknown>, sandboxTimeoutMs: number) => Promise<T>;
  onTimeoutResult: (timeoutMs: number) => T;
}

function wrapSingleTool(
  key: string,
  val: unknown,
  isExpired: () => boolean,
  hooks: McpDeadlineHooks,
  maxMcpTimeoutMs: number,
): unknown {
  if (typeof val !== 'function') return val;
  const fn = val as (...args: unknown[]) => unknown;
  if (key !== 'call_mcp') {
    return (...args: unknown[]) => {
      if (isExpired()) throw new Error('[CODEMODE_TIMED_OUT] codemode execution timed out');
      return fn(...args);
    };
  }
  return async (...args: unknown[]) => {
    if (isExpired()) throw new Error('[CODEMODE_TIMED_OUT] codemode execution timed out');
    const first = args[0];
    const explicit =
      first !== null && typeof first === 'object' && !Array.isArray(first)
        ? (first as Record<string, unknown>).timeoutMs
        : undefined;
    const initialMs =
      typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0 ? explicit : maxMcpTimeoutMs;
    let started = false;
    const scopedHooks: McpDeadlineHooks = {
      onCallStart(ms) {
        if (started) return;
        started = true;
        hooks.onCallStart(ms);
      },
      onProgress(ms) {
        hooks.onProgress(ms);
      },
      onCallEnd() {
        if (!started) return;
        started = false;
        hooks.onCallEnd();
      },
    };
    scopedHooks.onCallStart(initialMs);
    try {
      return await runWithMcpDeadlineHooks(scopedHooks, () => Promise.resolve(fn(...args)));
    } finally {
      scopedHooks.onCallEnd();
    }
  };
}

export async function runWithRenewableCodemodeDeadline<T>(
  options: RenewableCodemodeDeadlineOptions<T>,
): Promise<T> {
  const { baseTimeoutMs, maxMcpTimeoutMs } = options;
  const startedAt = Date.now();
  const hardCapAt = startedAt + maxMcpTimeoutMs;
  let currentDeadlineAt = startedAt + baseTimeoutMs;
  let activeCalls = 0;
  let settled = false;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeout!: (value: T) => void;

  const timeoutPromise = new Promise<T>((resolve) => {
    resolveTimeout = resolve;
  });

  const scheduleTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (settled || expired) return;
    const delay = Math.max(0, currentDeadlineAt - Date.now());
    timer = setTimeout(() => {
      if (settled || expired) return;
      expired = true;
      settled = true;
      timer = undefined;
      const reportedMs = currentDeadlineAt <= startedAt + baseTimeoutMs ? baseTimeoutMs : Date.now() - startedAt;
      resolveTimeout(options.onTimeoutResult(reportedMs));
    }, delay);
    timer.unref?.();
  };

  const extendDeadline = (extensionMs: number): void => {
    if (settled || expired) return;
    const candidate = Math.min(hardCapAt, Date.now() + extensionMs);
    if (candidate > currentDeadlineAt) {
      currentDeadlineAt = candidate;
      scheduleTimer();
    }
  };

  const hooks: McpDeadlineHooks = {
    onCallStart(timeoutMs = maxMcpTimeoutMs) {
      activeCalls += 1;
      extendDeadline(Math.max(baseTimeoutMs, timeoutMs));
    },
    onProgress(timeoutMs = maxMcpTimeoutMs) {
      if (activeCalls > 0) extendDeadline(Math.max(baseTimeoutMs, timeoutMs));
    },
    onCallEnd() {
      activeCalls = Math.max(0, activeCalls - 1);
      if (activeCalls === 0 && !settled && !expired) {
        const clamped = Math.min(currentDeadlineAt, Date.now() + baseTimeoutMs);
        if (clamped !== currentDeadlineAt) {
          currentDeadlineAt = clamped;
          scheduleTimer();
        }
      }
    },
  };

  const wrappedTools: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(options.tools)) {
    wrappedTools[key] = wrapSingleTool(key, val, () => expired, hooks, maxMcpTimeoutMs);
  }

  scheduleTimer();
  try {
    const execPromise = options.execute(wrappedTools, maxMcpTimeoutMs);
    execPromise.catch(() => undefined);
    const result = await Promise.race([execPromise, timeoutPromise]);
    settled = true;
    return result;
  } finally {
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
}
