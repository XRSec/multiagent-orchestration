/**
 * Purpose: Atomic watermark failure accounting helper for escalated memory-curator routine runs.
 * Context: Ensures failed, timed-out, or watermark-stalled curator runs increment consecutiveErrors and record lastErrorAt for backoff.
 * Exports/Usage: Export runWithCurationFailureAccounting, extractStateDirFromRoutineCommand, and CurationFailureAccountingParams.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:crypto, node:fs, node:path, and ./memory-curation-scope.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryScope } from './memory-curation-scope.ts';

const WATERMARK_STATE_FILENAME = 'memory-curation-state.json';

interface WatermarkCursor {
  readonly lastReviewedAt: string | null;
  readonly lastReviewedId: string;
}

export interface CurationFailureAccountingParams<T> {
  readonly scope: MemoryScope | undefined;
  readonly stateDir: string | undefined;
  readonly now?: () => Date;
  readonly run: () => Promise<T>;
}

export function extractStateDirFromRoutineCommand(command?: string): string | undefined {
  if (typeof command !== 'string' || !command.trim()) return undefined;
  const quoted = /--state-dir\s+"([^"]+)"/.exec(command);
  if (quoted?.[1]) return quoted[1];
  const bare = /--state-dir\s+(\S+)/.exec(command);
  return bare?.[1] || undefined;
}

function readStateRecord(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readEntryRecord(state: Record<string, unknown>, key: string): Record<string, unknown> {
  const raw = state[key];
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function extractCursor(entry: Record<string, unknown>): WatermarkCursor {
  const lastReviewedAt = typeof entry.lastReviewedAt === 'string' && entry.lastReviewedAt.trim()
    ? entry.lastReviewedAt
    : null;
  const lastReviewedId = typeof entry.lastReviewedId === 'string' ? entry.lastReviewedId : '';
  return { lastReviewedAt, lastReviewedId };
}

function normalizeNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function writeStateAtomicWx(filePath: string, state: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function recordCurationFailure(statePath: string, key: string, nowIso: string): void {
  const state = readStateRecord(statePath);
  const current = readEntryRecord(state, key);
  const cursor = extractCursor(current);
  const priorConsecutiveErrors = normalizeNonNegInt(current.consecutiveErrors);
  const lastCheckedAt = typeof current.lastCheckedAt === 'string' && current.lastCheckedAt.trim()
    ? current.lastCheckedAt
    : null;
  state[key] = {
    ...current,
    lastReviewedAt: cursor.lastReviewedAt,
    lastReviewedId: cursor.lastReviewedId,
    lastCheckedAt,
    hasBacklog: current.hasBacklog === true,
    remainingCount: normalizeNonNegInt(current.remainingCount),
    lastErrorAt: nowIso,
    consecutiveErrors: priorConsecutiveErrors + 1,
  };
  writeStateAtomicWx(statePath, state);
}

export async function runWithCurationFailureAccounting<T>(
  params: CurationFailureAccountingParams<T>,
): Promise<T> {
  if (!params.scope || !params.stateDir?.trim()) {
    return params.run();
  }
  const statePath = path.join(path.resolve(params.stateDir), WATERMARK_STATE_FILENAME);
  const key = `${params.scope.mode}:${params.scope.targetId}`;
  const before = extractCursor(readEntryRecord(readStateRecord(statePath), key));

  let executionErrored = false;
  try {
    return await params.run();
  } catch (error) {
    executionErrored = true;
    throw error;
  } finally {
    const after = extractCursor(readEntryRecord(readStateRecord(statePath), key));
    const advanced = after.lastReviewedAt !== before.lastReviewedAt || after.lastReviewedId !== before.lastReviewedId;
    if (executionErrored || !advanced) {
      const nowIso = (params.now?.() ?? new Date()).toISOString();
      recordCurationFailure(statePath, key, nowIso);
    }
  }
}
