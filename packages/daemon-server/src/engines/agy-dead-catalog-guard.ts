/**
 * Purpose: Dead/corrupt AGY model catalog detection and proactive broken local AGY runtime disposal.
 * Context: Detects unrecoverable empty/corrupt ACP catalog probe states and force-closes wedged local AGY child runtimes.
 * Exports/Usage: Export AgyDeadCatalogError, diagnoseDeadAgyCatalogError, isDeadAgyCatalogError, diagnoseAgyProbeTerminalState, disposeBrokenAgyChildRuntime.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and node:child_process.
 */
import type { ChildProcess } from 'node:child_process';

export const AGY_DEAD_MODEL_CATALOG_CODE = 'AGY_DEAD_MODEL_CATALOG';

export type DeadAgyCatalogReason =
  | 'empty_catalog'
  | 'corrupt_catalog'
  | 'terminal_catalog_error';

export interface DeadAgyCatalogDiagnosis {
  readonly dead: true;
  readonly reason: DeadAgyCatalogReason;
  readonly message: string;
}

const DEAD_CATALOG_ERROR_RE =
  /model\s+catalog\s+(?:is\s+)?(?:empty|corrupt(?:ed)?|dead|broken|unrecoverable|unavailable)|(?:empty|corrupt(?:ed)?|dead)\s+model\s+catalog|failed\s+to\s+(?:load|parse|read)\s+(?:the\s+)?model\s+catalog|no\s+models?\s+available\s+in\s+(?:the\s+)?catalog|session\/new\s+returned\s+(?:empty|no)\s+models|corrupt\s+agy\s+catalog/i;

export class AgyDeadCatalogError extends Error {
  readonly code = AGY_DEAD_MODEL_CATALOG_CODE;
  readonly reason: DeadAgyCatalogReason;

  constructor(reason: DeadAgyCatalogReason, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AgyDeadCatalogError';
    this.reason = reason;
  }
}

function extractTextAndCode(input: unknown): { code?: string; message: string } {
  if (input instanceof AgyDeadCatalogError) return { code: input.code, message: input.message };
  if (input instanceof Error) {
    const rawCode = (input as { code?: unknown }).code;
    const code = typeof rawCode === 'string' ? rawCode : undefined;
    return { code, message: input.message };
  }
  if (typeof input === 'string') return { message: input };
  if (input && typeof input === 'object') {
    const rec = input as { code?: unknown; message?: unknown; reason?: unknown; error?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : undefined;
    const parts = [rec.message, rec.reason, rec.error].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return { code, message: parts.join(' ') };
  }
  return { message: '' };
}

export function diagnoseDeadAgyCatalogError(input: unknown): DeadAgyCatalogDiagnosis | undefined {
  if (input instanceof AgyDeadCatalogError) {
    return { dead: true, reason: input.reason, message: input.message };
  }
  const { code, message } = extractTextAndCode(input);
  if (code === AGY_DEAD_MODEL_CATALOG_CODE || code === 'AGY_CATALOG_CORRUPT' || code === 'AGY_CATALOG_EMPTY') {
    const reason: DeadAgyCatalogReason = code === 'AGY_CATALOG_EMPTY' ? 'empty_catalog' : 'corrupt_catalog';
    return { dead: true, reason, message: message || `AGY model catalog hit terminal ${reason} state.` };
  }
  if (message && DEAD_CATALOG_ERROR_RE.test(message)) {
    const reason: DeadAgyCatalogReason = /empty|no\s+models/i.test(message)
      ? 'empty_catalog'
      : /corrupt/i.test(message)
        ? 'corrupt_catalog'
        : 'terminal_catalog_error';
    return { dead: true, reason, message };
  }
  return undefined;
}

export function isDeadAgyCatalogError(input: unknown): boolean {
  return diagnoseDeadAgyCatalogError(input) !== undefined;
}

export function diagnoseAgyProbeTerminalState(
  sessionNewResult: unknown,
  baseModelsCount: number,
): DeadAgyCatalogDiagnosis | undefined {
  if (!sessionNewResult || typeof sessionNewResult !== 'object' || Array.isArray(sessionNewResult)) {
    return {
      dead: true,
      reason: 'corrupt_catalog',
      message: 'AGY catalog session/new returned corrupt non-object result.',
    };
  }
  const rec = sessionNewResult as { configOptions?: unknown; models?: unknown };
  if (rec.configOptions !== undefined && !Array.isArray(rec.configOptions)) {
    return {
      dead: true,
      reason: 'corrupt_catalog',
      message: 'AGY catalog session/new returned corrupt configOptions payload.',
    };
  }
  if (rec.models !== undefined) {
    const modelsObj = rec.models && typeof rec.models === 'object' ? (rec.models as { availableModels?: unknown }) : undefined;
    if (!modelsObj || (modelsObj.availableModels !== undefined && !Array.isArray(modelsObj.availableModels))) {
      return {
        dead: true,
        reason: 'corrupt_catalog',
        message: 'AGY catalog session/new returned corrupt models payload.',
      };
    }
  }
  if (baseModelsCount === 0) {
    return {
      dead: true,
      reason: 'empty_catalog',
      message: 'AGY catalog session/new returned empty model catalog.',
    };
  }
  return undefined;
}

export function disposeBrokenAgyChildRuntime(
  child: ChildProcess | undefined,
  reader?: { close(): void },
  forceKillGraceMs = 300,
): void {
  try {
    reader?.close();
  } catch {
    // Best-effort line-reader teardown.
  }
  if (!child) return;
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // Ignore stream destroy failures on already-closed pipes.
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore ESRCH if child exited concurrently.
      }
    }
  }, forceKillGraceMs);
  killTimer.unref?.();
  child.once('exit', () => clearTimeout(killTimer));
}
