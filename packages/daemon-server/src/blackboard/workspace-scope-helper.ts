/**
 * Purpose: Pure workspace-path normalization and SQLite scope routing helpers for GroupBlackboardStore.
 * Context: Enables zero-migration cwd-partitioned 'workspace' digests inside group_blackboard_digests while keeping group-blackboard-store.ts <= 500 lines.
 * Exports/Usage: Export normalizeWorkspaceRoot, resolveConversationCwd, defaultDigestPrefixForScope, inferDigestScopeType, mapDigestRowWithWorkspace, buildListDigestsQuery, buildSearchDigestScopeClause, resolveDigestWriteTarget.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:path, node:sqlite).
 */
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { asOptString, asString, type SqlRow } from '../db/schema.ts';
import type { BlackboardDigestRecord, DigestPrefix, DigestScopeType, DigestStatus } from './types.ts';

export interface ListDigestsQueryOptions {
  readonly conversationId?: string;
  readonly workspaceRoot?: string;
  readonly scopeType?: DigestScopeType;
  readonly status?: DigestStatus | 'all';
  readonly includeGlobal?: boolean;
  readonly includeWorkspace?: boolean;
}

export function normalizeWorkspaceRoot(cwd?: string | null): string | null {
  if (typeof cwd !== 'string') return null;
  const trimmed = cwd.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

export function resolveConversationCwd(db: DatabaseSync, conversationId?: string | null): string | null {
  if (!conversationId) return null;
  try {
    const row = db
      .prepare('SELECT cwd FROM conversations WHERE id = ?')
      .get(conversationId) as { cwd?: unknown } | undefined;
    return typeof row?.cwd === 'string' ? normalizeWorkspaceRoot(row.cwd) : null;
  } catch {
    return null;
  }
}

export function defaultDigestPrefixForScope(scopeType: DigestScopeType): DigestPrefix {
  if (scopeType === 'global') return 'G';
  if (scopeType === 'workspace') return 'W';
  return 'S';
}

export function inferDigestScopeType(keyId?: string, explicit?: DigestScopeType): DigestScopeType {
  if (explicit !== undefined) return explicit;
  if (keyId?.startsWith('G-')) return 'global';
  if (keyId?.startsWith('W-')) return 'workspace';
  return 'group';
}

export function mapDigestRowWithWorkspace(row: SqlRow): BlackboardDigestRecord {
  const scopeType = asString(row.scope_type) as DigestScopeType;
  const convId = asString(row.conversation_id);
  return {
    id: asString(row.id),
    scopeType,
    conversationId: scopeType === 'group' && convId ? convId : null,
    workspaceRoot: scopeType === 'workspace' && convId ? convId : null,
    keyId: asString(row.key_id),
    content: asString(row.content),
    status: asString(row.status) as DigestStatus,
    supersededBy: asOptString(row.superseded_by) ?? null,
    updatedAt: asString(row.updated_at),
  };
}

interface DigestScopeQueryPart {
  readonly earlyEmpty?: boolean;
  readonly clause?: string;
  readonly args: SQLInputValue[];
}

function buildExplicitScopeClause(
  scopeType: DigestScopeType,
  conversationId: string | undefined,
  ws: string | null,
): DigestScopeQueryPart {
  if (scopeType === 'global') return { clause: "scope_type = 'global'", args: [] };
  if (scopeType === 'workspace') {
    if (!ws) return { earlyEmpty: true, args: [] };
    return { clause: "scope_type = 'workspace' AND conversation_id = ?", args: [ws] };
  }
  if (conversationId) return { clause: "scope_type = 'group' AND conversation_id = ?", args: [conversationId] };
  return { clause: "scope_type = 'group'", args: [] };
}

function buildCombinedScopeClause(
  conversationId: string | undefined,
  ws: string | null,
  includeGlobal: boolean,
  includeWorkspace: boolean,
): DigestScopeQueryPart {
  const orParts: string[] = [];
  const args: SQLInputValue[] = [];
  if (conversationId) {
    orParts.push("(scope_type = 'group' AND conversation_id = ?)");
    args.push(conversationId);
  }
  if (ws && (!conversationId || includeWorkspace)) {
    orParts.push("(scope_type = 'workspace' AND conversation_id = ?)");
    args.push(ws);
  }
  if (orParts.length === 0) {
    return includeGlobal ? { args: [] } : { clause: "scope_type != 'global'", args: [] };
  }
  if (includeGlobal) orParts.push("scope_type = 'global'");
  return { clause: `(${orParts.join(' OR ')})`, args };
}

function resolveDigestQueryWorkspace(db: DatabaseSync, options?: ListDigestsQueryOptions): string | null {
  return normalizeWorkspaceRoot(options?.workspaceRoot) ?? resolveConversationCwd(db, options?.conversationId);
}

export function buildListDigestsQuery(
  db: DatabaseSync,
  options?: ListDigestsQueryOptions,
): { readonly earlyEmpty?: boolean; readonly whereSql: string; readonly args: SQLInputValue[] } {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (options?.status !== 'all') {
    clauses.push('status = ?');
    args.push(options?.status ?? 'active');
  }
  const ws = resolveDigestQueryWorkspace(db, options);
  const scopePart = options?.scopeType
    ? buildExplicitScopeClause(options.scopeType, options.conversationId, ws)
    : buildCombinedScopeClause(options?.conversationId, ws, options?.includeGlobal !== false, options?.includeWorkspace !== false);
  if (scopePart.earlyEmpty) return { earlyEmpty: true, whereSql: '', args: [] };
  if (scopePart.clause) {
    clauses.push(scopePart.clause);
    args.push(...scopePart.args);
  }
  return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', args };
}

export function buildSearchDigestScopeClause(
  db: DatabaseSync,
  conversationId: string,
): { readonly clause: string; readonly args: SQLInputValue[] } {
  const ws = resolveConversationCwd(db, conversationId);
  if (ws) {
    return {
      clause: "(scope_type = 'global' OR (scope_type = 'workspace' AND conversation_id = ?) OR (scope_type = 'group' AND conversation_id = ?))",
      args: [ws, conversationId],
    };
  }
  return {
    clause: "(scope_type = 'global' OR (scope_type = 'group' AND conversation_id = ?))",
    args: [conversationId],
  };
}

export function resolveDigestWriteTarget(
  db: DatabaseSync,
  conversationId: string,
  requestedScope: DigestScopeType,
  explicitWorkspaceRoot?: string | null,
): { readonly scopeType: DigestScopeType; readonly dbConvId: string } {
  if (requestedScope === 'global') return { scopeType: 'global', dbConvId: '' };
  if (requestedScope === 'workspace') {
    const ws = normalizeWorkspaceRoot(explicitWorkspaceRoot) ?? resolveConversationCwd(db, conversationId);
    if (ws) return { scopeType: 'workspace', dbConvId: ws };
    if (conversationId) return { scopeType: 'group', dbConvId: conversationId };
    throw new Error('Cannot resolve workspaceRoot or conversationId for workspace digest.');
  }
  if (!conversationId) throw new Error('conversationId is required for group digest.');
  return { scopeType: 'group', dbConvId: conversationId };
}
