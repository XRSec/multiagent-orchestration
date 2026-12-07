/**
 * Purpose: Short-window duplicate-spawn matcher for Broker-managed child harness runs.
 * Context: Prevents duplicate child processes when transient codemode/MCP retries re-issue identical spawns within 15s.
 * Exports/Usage: Export DEFAULT_SPAWN_DEDUPE_WINDOW_MS, normalizeSpawnTitle, and findRecentDuplicateRunningHarness.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and ../contracts.ts.
 */
import type { ManagedHarnessRunRecord } from '../contracts.ts';

export const DEFAULT_SPAWN_DEDUPE_WINDOW_MS = 15_000;

export interface SpawnDedupeInput {
  readonly parentConversationId: string;
  readonly parentThreadId?: string | null;
  readonly harness?: string;
  readonly role?: string;
  readonly agentName?: string;
  readonly title?: string;
}

export function normalizeSpawnTitle(title: string | undefined): string {
  return typeof title === 'string' ? title.trim().toLowerCase() : '';
}

function parseTimestampMs(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveEffectiveRole(input: SpawnDedupeInput): string {
  return input.role?.trim() || input.agentName?.trim() || 'worker';
}

function matchesDedupeScope(
  run: ManagedHarnessRunRecord,
  input: SpawnDedupeInput,
  role: string,
  normalizedTitle: string,
): boolean {
  if (run.status !== 'running') return false;
  if (run.parentConversationId !== input.parentConversationId || run.role !== role) return false;
  if (input.harness && run.harness !== input.harness) return false;
  if (input.parentThreadId !== undefined && (run.parentThreadId ?? null) !== (input.parentThreadId ?? null)) return false;
  return normalizeSpawnTitle(run.title) === normalizedTitle;
}

export function findRecentDuplicateRunningHarness(
  runs: readonly ManagedHarnessRunRecord[],
  input: SpawnDedupeInput,
  nowMs: number = Date.now(),
  windowMs: number = DEFAULT_SPAWN_DEDUPE_WINDOW_MS,
): ManagedHarnessRunRecord | undefined {
  const normalizedTitle = normalizeSpawnTitle(input.title);
  if (!normalizedTitle || !Number.isFinite(nowMs) || !Number.isFinite(windowMs) || windowMs < 0) {
    return undefined;
  }
  const role = resolveEffectiveRole(input);
  let bestMatch: ManagedHarnessRunRecord | undefined;
  let bestStartedMs = -Infinity;

  for (const run of runs) {
    if (!matchesDedupeScope(run, input, role, normalizedTitle)) continue;
    const startedMs = parseTimestampMs(run.startedAt);
    if (startedMs === undefined) continue;
    const elapsedMs = nowMs - startedMs;
    if (elapsedMs < 0 || elapsedMs > windowMs) continue;
    if (!bestMatch || startedMs > bestStartedMs) {
      bestMatch = run;
      bestStartedMs = startedMs;
    }
  }

  return bestMatch;
}
