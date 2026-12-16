/**
 * Purpose: SQLite-backed three-tier partner memory store (DM private & group private) with Byte-0 prompt-cache-safe tail injection.
 * Context: Implements Track T132 & T179 persistent partner preferences, decisions, facts, and workflows without altering db/schema.ts.
 * Exports/Usage: Export PartnerMemoryScopeKind, PartnerMemoryCategory, PartnerMemoryStatus, PartnerMemoryRecord, PartnerMemoryStore, formatPartnerMemoryTailBlock, appendPartnerMemoryToUserPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:sqlite, node:crypto), ./workspace-scope-helper.ts, ../db/schema.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { asNumber, asOptString, asString, type SqlRow } from '../db/schema.ts';
import { normalizeWorkspaceRoot } from './workspace-scope-helper.ts';

export type PartnerMemoryScopeKind = 'dm' | 'group_private';
export type PartnerMemoryCategory = 'preference' | 'decision' | 'fact' | 'workflow';
export type PartnerMemoryStatus = 'active' | 'superseded' | 'revoked';

export interface PartnerMemoryRecord {
  readonly id: string;
  readonly partnerId: string;
  readonly scopeKind?: PartnerMemoryScopeKind;
  readonly scopeId?: string;
  readonly workspaceRoot: string;
  readonly category: PartnerMemoryCategory;
  readonly keySlug: string;
  readonly content: string;
  readonly sourceConversationId: string | null;
  readonly confidence: number;
  readonly status: PartnerMemoryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPartnerMemoryInput {
  readonly id?: string;
  readonly partnerId: string;
  readonly scopeKind?: PartnerMemoryScopeKind;
  readonly scopeId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly category: PartnerMemoryCategory;
  readonly keySlug: string;
  readonly content: string;
  readonly sourceConversationId?: string | null;
  readonly confidence?: number;
  readonly nowIso?: string;
}

export interface ListPartnerMemoriesInput {
  readonly partnerId: string;
  readonly scopeKind?: PartnerMemoryScopeKind;
  readonly scopeId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly category?: PartnerMemoryCategory;
  readonly limit?: number;
}

const VALID_SCOPE_KINDS = new Set<PartnerMemoryScopeKind>(['dm', 'group_private']);
const VALID_CATEGORIES = new Set<PartnerMemoryCategory>(['preference', 'decision', 'fact', 'workflow']);
const VALID_STATUSES = new Set<PartnerMemoryStatus>(['active', 'superseded', 'revoked']);
const DEFAULT_MAX_TAIL_CHARS = 2_400;
const PARTNER_MEMORY_DDL = `
CREATE TABLE IF NOT EXISTS partner_memories (
  id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, workspace_root TEXT NOT NULL DEFAULT '*',
  category TEXT NOT NULL, key_slug TEXT NOT NULL, content TEXT NOT NULL,
  source_conversation_id TEXT DEFAULT NULL, confidence REAL NOT NULL DEFAULT 0.8,
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_memories_lookup
  ON partner_memories(partner_id, status, workspace_root, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_memories_slug
  ON partner_memories(partner_id, workspace_root, key_slug, status);`;

function normalizeWorkspaceScope(workspaceRoot?: string | null): string {
  if (typeof workspaceRoot !== 'string') return '*';
  const trimmed = workspaceRoot.trim();
  if (!trimmed || trimmed === '*') return '*';
  return normalizeWorkspaceRoot(trimmed) ?? '*';
}

function normalizeScopeKind(raw?: string): PartnerMemoryScopeKind {
  if (raw === undefined) return 'dm';
  if (VALID_SCOPE_KINDS.has(raw as PartnerMemoryScopeKind)) return raw as PartnerMemoryScopeKind;
  throw new Error(`Invalid partner memory scopeKind: ${raw}`);
}

function normalizeCategory(raw: string): PartnerMemoryCategory {
  if (VALID_CATEGORIES.has(raw as PartnerMemoryCategory)) return raw as PartnerMemoryCategory;
  throw new Error(`Invalid partner memory category: ${raw}`);
}

function normalizeStatus(raw: string): PartnerMemoryStatus {
  return VALID_STATUSES.has(raw as PartnerMemoryStatus) ? (raw as PartnerMemoryStatus) : 'active';
}

function clampConfidence(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0.8;
  return Math.max(0, Math.min(1, raw));
}

function normalizeRequiredText(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`PartnerMemoryStore requires non-empty ${fieldName}`);
  return trimmed;
}

function resolveUpsertScope(input: UpsertPartnerMemoryInput): {
  readonly scopeKind: PartnerMemoryScopeKind;
  readonly scopeId: string;
  readonly workspaceRoot: string;
} {
  const scopeKind = normalizeScopeKind(input.scopeKind);
  if (scopeKind === 'group_private') {
    const scopeId = normalizeRequiredText(input.scopeId ?? '', 'scopeId');
    return { scopeKind, scopeId, workspaceRoot: normalizeWorkspaceScope(input.workspaceRoot) };
  }
  const workspaceRoot = normalizeWorkspaceScope(input.workspaceRoot ?? input.scopeId);
  const scopeId = typeof input.scopeId === 'string' && input.scopeId.trim()
    ? normalizeWorkspaceScope(input.scopeId)
    : workspaceRoot;
  return { scopeKind: 'dm', scopeId, workspaceRoot };
}

function mapMemoryRow(row: SqlRow): PartnerMemoryRecord {
  const scopeKind = normalizeScopeKind(asOptString(row.scope_kind) ?? 'dm');
  const workspaceRoot = asString(row.workspace_root);
  const rawScopeId = asOptString(row.scope_id) ?? '';
  return {
    id: asString(row.id),
    partnerId: asString(row.partner_id),
    scopeKind,
    scopeId: rawScopeId || (scopeKind === 'dm' ? workspaceRoot : ''),
    workspaceRoot,
    category: normalizeCategory(asString(row.category)),
    keySlug: asString(row.key_slug),
    content: asString(row.content),
    sourceConversationId: asOptString(row.source_conversation_id) ?? null,
    confidence: asNumber(row.confidence),
    status: normalizeStatus(asString(row.status)),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export class PartnerMemoryStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(PARTNER_MEMORY_DDL);
    this.ensureScopeMigration();
  }

  private ensureScopeMigration(): void {
    const cols = this.db.prepare('PRAGMA table_info(partner_memories)').all() as Array<{ name?: string }>;
    const names = new Set(cols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
    if (!names.has('scope_kind')) {
      this.db.exec("ALTER TABLE partner_memories ADD COLUMN scope_kind TEXT NOT NULL DEFAULT 'dm'");
    }
    if (!names.has('scope_id')) {
      this.db.exec("ALTER TABLE partner_memories ADD COLUMN scope_id TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("UPDATE partner_memories SET scope_id = workspace_root WHERE scope_kind = 'dm' AND scope_id = ''");
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_partner_memories_scope ON partner_memories(partner_id, scope_kind, scope_id, status, updated_at DESC);',
    );
  }

  private withTx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  getById(id: string): PartnerMemoryRecord | undefined {
    const row = this.db.prepare('SELECT * FROM partner_memories WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapMemoryRow(row) : undefined;
  }

  upsertMemory(input: UpsertPartnerMemoryInput): PartnerMemoryRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const scope = resolveUpsertScope(input);
    const record: PartnerMemoryRecord & { readonly scopeKind: PartnerMemoryScopeKind; readonly scopeId: string } = {
      id: input.id?.trim() || `pmem_${randomUUID()}`,
      partnerId: normalizeRequiredText(input.partnerId, 'partnerId'),
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      workspaceRoot: scope.workspaceRoot,
      category: normalizeCategory(input.category),
      keySlug: normalizeRequiredText(input.keySlug, 'keySlug'),
      content: normalizeRequiredText(input.content, 'content'),
      sourceConversationId: input.sourceConversationId?.trim() || null,
      confidence: clampConfidence(input.confidence),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    return this.withTx(() => this.tryRefreshExistingActive(record) ?? this.insertActiveMemory(record));
  }

  private tryRefreshExistingActive(
    rec: PartnerMemoryRecord & { readonly scopeKind: PartnerMemoryScopeKind; readonly scopeId: string },
  ): PartnerMemoryRecord | undefined {
    const existing = this.db.prepare(
      `SELECT * FROM partner_memories
       WHERE partner_id = ? AND scope_kind = ? AND scope_id = ? AND key_slug = ? AND status = 'active'
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    ).get(rec.partnerId, rec.scopeKind, rec.scopeId, rec.keySlug) as SqlRow | undefined;
    if (!existing) return undefined;

    if (asString(existing.content) === rec.content && asString(existing.category) === rec.category) {
      const existingId = asString(existing.id);
      this.db.prepare(
        `UPDATE partner_memories
         SET confidence = ?, source_conversation_id = COALESCE(?, source_conversation_id), updated_at = ?
         WHERE id = ?`,
      ).run(Math.max(asNumber(existing.confidence), rec.confidence), rec.sourceConversationId, rec.updatedAt, existingId);
      return this.getById(existingId);
    }

    this.db.prepare(
      `UPDATE partner_memories SET status = 'superseded', updated_at = ?
       WHERE partner_id = ? AND scope_kind = ? AND scope_id = ? AND key_slug = ? AND status = 'active'`,
    ).run(rec.updatedAt, rec.partnerId, rec.scopeKind, rec.scopeId, rec.keySlug);
    return undefined;
  }

  private insertActiveMemory(
    rec: PartnerMemoryRecord & { readonly scopeKind: PartnerMemoryScopeKind; readonly scopeId: string },
  ): PartnerMemoryRecord {
    this.db.prepare(
      `INSERT INTO partner_memories
         (id, partner_id, scope_kind, scope_id, workspace_root, category, key_slug, content, source_conversation_id, confidence, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      rec.id, rec.partnerId, rec.scopeKind, rec.scopeId, rec.workspaceRoot,
      rec.category, rec.keySlug, rec.content, rec.sourceConversationId, rec.confidence, rec.createdAt, rec.updatedAt,
    );
    return this.getById(rec.id)!;
  }

  listActiveMemories(input: ListPartnerMemoriesInput): PartnerMemoryRecord[] {
    const partnerId = normalizeRequiredText(input.partnerId, 'partnerId');
    const scopeKind = normalizeScopeKind(input.scopeKind);
    const clauses = ['partner_id = ?', 'scope_kind = ?', "status = 'active'"];
    const args: SQLInputValue[] = [partnerId, scopeKind];

    if (scopeKind === 'group_private') {
      clauses.push('scope_id = ?');
      args.push(normalizeRequiredText(input.scopeId ?? '', 'scopeId'));
    } else {
      const ws = normalizeWorkspaceScope(input.workspaceRoot ?? input.scopeId);
      if (ws === '*') {
        clauses.push("scope_id = '*'");
      } else {
        clauses.push("(scope_id = ? OR scope_id = '*')");
        args.push(ws);
      }
    }

    if (input.category !== undefined) {
      clauses.push('category = ?');
      args.push(normalizeCategory(input.category));
    }
    const limitSql = input.limit !== undefined ? ' LIMIT ?' : '';
    if (input.limit !== undefined) args.push(Math.max(1, Math.floor(input.limit)));

    const rows = this.db
      .prepare(`SELECT * FROM partner_memories WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, rowid DESC${limitSql}`)
      .all(...args) as SqlRow[];
    return rows.map(mapMemoryRow);
  }

  revokeMemory(id: string): PartnerMemoryRecord | undefined {
    const cleanId = id.trim();
    if (!cleanId) return undefined;
    this.db.prepare("UPDATE partner_memories SET status = 'revoked', updated_at = ? WHERE id = ?").run(new Date().toISOString(), cleanId);
    return this.getById(cleanId);
  }

  supersedeMemory(oldId: string, newInput: UpsertPartnerMemoryInput): PartnerMemoryRecord {
    const cleanOldId = normalizeRequiredText(oldId, 'oldId');
    const now = newInput.nowIso ?? new Date().toISOString();
    return this.withTx(() => {
      this.db.prepare("UPDATE partner_memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'").run(now, cleanOldId);
      return this.upsertMemory({ ...newInput, nowIso: now });
    });
  }

  pruneExcessMemories(
    partnerId: string,
    workspaceRoot?: string | null,
    maxActive = 40,
    options?: { readonly scopeKind?: PartnerMemoryScopeKind; readonly scopeId?: string | null },
  ): number {
    const cleanPartnerId = normalizeRequiredText(partnerId, 'partnerId');
    const scopeKind = normalizeScopeKind(options?.scopeKind);
    const scopeId = scopeKind === 'group_private'
      ? normalizeRequiredText(options?.scopeId ?? '', 'scopeId')
      : normalizeWorkspaceScope(workspaceRoot ?? options?.scopeId);
    const keepCount = Math.max(0, Math.floor(maxActive));
    const now = new Date().toISOString();

    return this.withTx(() => {
      const activeRows = this.db.prepare(
        `SELECT id FROM partner_memories
         WHERE partner_id = ? AND scope_kind = ? AND scope_id = ? AND status = 'active'
         ORDER BY updated_at DESC, rowid DESC`,
      ).all(cleanPartnerId, scopeKind, scopeId) as Array<{ id: string }>;
      const overflow = activeRows.slice(keepCount);
      if (overflow.length === 0) return 0;

      const stmt = this.db.prepare("UPDATE partner_memories SET status = 'superseded', updated_at = ? WHERE id = ?");
      for (const row of overflow) stmt.run(now, row.id);
      return overflow.length;
    });
  }

  deleteMemoriesForPartner(partnerId: string): number {
    const cleanId = partnerId.trim();
    if (!cleanId) return 0;
    const info = this.db.prepare('DELETE FROM partner_memories WHERE partner_id = ?').run(cleanId);
    return Number(info.changes ?? 0);
  }

  deleteGroupPrivateMemoriesForConversation(conversationId: string): number {
    const cleanId = conversationId.trim();
    if (!cleanId) return 0;
    const info = this.db
      .prepare("DELETE FROM partner_memories WHERE scope_kind = 'group_private' AND scope_id = ?")
      .run(cleanId);
    return Number(info.changes ?? 0);
  }

  listGroupPrivateConversationIds(partnerId: string): string[] {
    const cleanId = partnerId.trim();
    if (!cleanId) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT scope_id FROM partner_memories
         WHERE partner_id = ? AND scope_kind = 'group_private' AND status = 'active' AND scope_id != ''
         ORDER BY scope_id ASC`,
      )
      .all(cleanId) as Array<{ scope_id?: string }>;
    return rows.map((r) => r.scope_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
}

function formatMemoryBullet(memory: PartnerMemoryRecord): string {
  return `- [${memory.category}/${memory.keySlug}] ${memory.content.replace(/\s+/g, ' ').trim()}`;
}

export function formatPartnerMemoryTailBlock(
  memories: readonly PartnerMemoryRecord[],
  maxChars = DEFAULT_MAX_TAIL_CHARS,
  tagName = 'partner_companion_memory',
): string {
  if (memories.length === 0) return '';
  const openTag = `<${tagName}>`;
  const closeTag = `</${tagName}>`;
  const budget = Math.max(0, Math.floor(maxChars));
  const overhead = openTag.length + closeTag.length + 2;
  if (budget <= overhead) return '';

  const lines: string[] = [];
  let usedChars = overhead;
  for (const memory of memories) {
    const bullet = formatMemoryBullet(memory);
    const addition = lines.length === 0 ? bullet.length : bullet.length + 1;
    if (usedChars + addition <= budget) {
      lines.push(bullet);
      usedChars += addition;
      continue;
    }
    if (lines.length === 0 && budget - overhead > 4) lines.push(`${bullet.slice(0, budget - overhead - 3)}...`);
    break;
  }
  return lines.length === 0 ? '' : `${openTag}\n${lines.join('\n')}\n${closeTag}`;
}

export function appendPartnerMemoryToUserPrompt(
  userPrompt: string,
  memories: readonly PartnerMemoryRecord[],
  maxChars = DEFAULT_MAX_TAIL_CHARS,
  tagName = 'partner_companion_memory',
): string {
  const block = formatPartnerMemoryTailBlock(memories, maxChars, tagName);
  return block ? `${userPrompt}\n\n${block}` : userPrompt;
}
