/**
 * Purpose: Bounded AbortController timeout wrapper for fetch requests that composes safely with caller AbortSignals.
 * Context: Prevents half-open sockets or stalled Daemon restarts from hanging /api/health probes indefinitely.
 * Exports/Usage: Export DEFAULT_HEALTH_TIMEOUT_MS, RequestTimeoutOptions, and fetchWithTimeout.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) or modern browser fetch/AbortController.
 */

export const DEFAULT_HEALTH_TIMEOUT_MS = 4_000;

export interface RequestTimeoutOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function fetchWithTimeout(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init?: RequestInit & { readonly timeoutMs?: number },
): Promise<Response> {
  const timeoutMs = init?.timeoutMs;
  if (!init || timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchFn(url, init);
  }
  const { timeoutMs: _unused, signal: callerSignal, ...restInit } = init;
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchFn(url, { ...restInit, signal: controller.signal });
  } catch (err) {
    if (timedOut) throw new Error(`Request timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}
