/**
 * Purpose: Idempotent SQLite conversations.meta_json migration and JSON parse/merge helpers.
 * Context: Keeps schema.ts and sqlite-store.ts <= 500 lines while persisting conversation.cwd and shallow-merged conversation.meta.
 * Exports/Usage: Export ensureConversationMetaColumn, parseConversationMetaJson, serializeConversationMeta, mergeConversationMeta, buildConversationUpdateParams.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationRecord, UpdateConversationInput } from '../contracts.ts';

export function ensureConversationMetaColumn(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'meta_json')) {
    db.exec('ALTER TABLE conversations ADD COLUMN meta_json TEXT DEFAULT NULL;');
  }
}

export function parseConversationMetaJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    return Object.keys(record).length > 0 ? record : undefined;
  } catch {
    return undefined;
  }
}

export function serializeConversationMeta(meta: Record<string, unknown> | undefined): string | null {
  return meta && Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
}

export function mergeConversationMeta(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!patch) return existing;
  const next: Record<string, unknown> = { ...(existing ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface ConversationUpdateParams {
  readonly title: string;
  readonly cwd: string;
  readonly metaJson: string | null;
  readonly archivedAt: string | null;
  readonly trashedAt: string | null;
  readonly updatedAt: string;
}

export function buildConversationUpdateParams(
  existing: ConversationRecord,
  patch: UpdateConversationInput,
  now: string,
): ConversationUpdateParams {
  const mergedMeta = patch.meta !== undefined ? mergeConversationMeta(existing.meta, patch.meta) : existing.meta;
  return {
    title: patch.title !== undefined ? patch.title.trim() : existing.title,
    cwd: patch.cwd !== undefined ? patch.cwd.trim() : existing.cwd,
    metaJson: serializeConversationMeta(mergedMeta),
    archivedAt: patch.archived === undefined ? existing.archivedAt : patch.archived ? (existing.archivedAt ?? now) : null,
    trashedAt: patch.trashed === undefined ? existing.trashedAt : patch.trashed ? (existing.trashedAt ?? now) : null,
    updatedAt: now,
  };
}
