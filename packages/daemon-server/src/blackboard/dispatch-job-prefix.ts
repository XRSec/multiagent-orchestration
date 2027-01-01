/**
 * Purpose: Unique short-prefix lookup and ambiguity/not-found error formatting for Group Lead dispatch jobs.
 * Context: Resolves truncated djob_<hex> prefixes in manage_job, reply_lead, and ask_lead without guessing on collisions.
 * Exports/Usage: Export resolveDispatchJobInConversation from './dispatch-job-prefix.ts'.
 * Prerequisites: Node >= 22.18.0 (node:sqlite, erasableSyntaxOnly) and ../contracts-dispatch.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';

type SqlRow = Record<string, unknown>;

const MAX_AMBIGUOUS_CANDIDATES = 5;

function notFoundError(jobId: string, conversationId: string): Error {
  return new Error(
    `[DISPATCH_JOB_NOT_FOUND] Dispatch job "${jobId}" not found in conversation "${conversationId}". Call tools.manage_job({ action: "list" }) to inspect valid jobIds.`,
  );
}

function ambiguousError(prefix: string, conversationId: string, matches: readonly DispatchJobRecord[]): Error {
  const candidates = matches
    .slice(0, MAX_AMBIGUOUS_CANDIDATES)
    .map((j) => `${j.id} (${j.status}, target=${j.targetPartnerId})`)
    .join(', ');
  const suffix = matches.length >= 10
    ? ' (showing first 5)'
    : matches.length > MAX_AMBIGUOUS_CANDIDATES
      ? ` (showing ${MAX_AMBIGUOUS_CANDIDATES} of ${matches.length})`
      : '';
  return new Error(
    `[DISPATCH_JOB_AMBIGUOUS] Ambiguous dispatch jobId prefix "${prefix}" matched multiple jobs in conversation "${conversationId}": ${candidates}${suffix}. Provide the full jobId.`,
  );
}

export function resolveDispatchJobInConversation(
  db: DatabaseSync,
  mapJobRow: (row: SqlRow) => DispatchJobRecord,
  conversationId: string,
  rawJobId: string,
): DispatchJobRecord {
  const needle = rawJobId.trim();
  if (!needle) throw notFoundError(rawJobId, conversationId);

  const exactRow = db.prepare('SELECT * FROM group_dispatch_jobs WHERE id = ?').get(needle) as SqlRow | undefined;
  if (exactRow) {
    const exact = mapJobRow(exactRow);
    if (exact.conversationId !== conversationId) throw notFoundError(needle, conversationId);
    return exact;
  }

  const prefixRows = db
    .prepare(
      `SELECT * FROM group_dispatch_jobs
       WHERE conversation_id = ? AND SUBSTR(id, 1, LENGTH(?)) = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 10`,
    )
    .all(conversationId, needle, needle) as SqlRow[];
  const matches = prefixRows.map(mapJobRow);
  if (matches.length === 1) return matches[0]!;
  if (matches.length >= 2) throw ambiguousError(needle, conversationId, matches);
  throw notFoundError(needle, conversationId);
}
