/**
 * Purpose: Transactional SQLite store for group conversation settings and member role/harness mutations.
 * Context: Shares DaemonSqliteStore without altering sqlite-store.ts line budget or core schema.
 * Exports/Usage: Export ConversationMemberStore from './db/conversation-member-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./sqlite-store.ts.
 */
import type { AvatarHue, HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  GroupSettingsError,
  normalizeEscalationRedLines,
  normalizeExtraDirs,
  type ConversationMemberRecord,
  type ConversationRecord,
  type GroupAutonomyPolicy,
  type GroupReplyMode,
  type MemberRole,
} from '../contracts.ts';
import { serializeConversationMeta } from './conversation-meta-migration.ts';
import type { DaemonSqliteStore } from './sqlite-store.ts';

export interface AddMemberStoreInput {
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly role?: MemberRole;
}

export interface UpdateMemberStoreInput {
  readonly role?: MemberRole;
  readonly harness?: HarnessId;
}

function pickLowestPositionMember(members: readonly ConversationMemberRecord[]): ConversationMemberRecord | undefined {
  if (members.length === 0) return undefined;
  return [...members].sort((a, b) => a.position - b.position || a.partnerId.localeCompare(b.partnerId))[0];
}

function computeNextPosition(members: readonly ConversationMemberRecord[]): number {
  let maxPos = -1;
  for (const m of members) {
    if (m.position > maxPos) maxPos = m.position;
  }
  return maxPos + 1;
}

function readExistingExtraDirs(meta: Record<string, unknown> | undefined): readonly string[] | undefined {
  if (!meta || !Array.isArray(meta.extraDirs)) return undefined;
  return meta.extraDirs.filter((item): item is string => typeof item === 'string');
}

function applyAutonomyMetaPatch(
  nextMeta: Record<string, unknown>,
  patch: { readonly autonomyPolicy?: GroupAutonomyPolicy; readonly escalationRedLines?: readonly string[] },
): void {
  if (patch.autonomyPolicy !== undefined) nextMeta.autonomyPolicy = patch.autonomyPolicy;
  if (patch.escalationRedLines !== undefined) {
    const normalized = normalizeEscalationRedLines(patch.escalationRedLines);
    if (normalized.length > 0) nextMeta.escalationRedLines = normalized;
    else delete nextMeta.escalationRedLines;
  }
}

function buildNextGroupMeta(
  existingMeta: Record<string, unknown> | undefined,
  patch: {
    readonly extraDirs?: readonly string[];
    readonly avatar?: string | null;
    readonly avatarColor?: AvatarHue | null;
    readonly autonomyPolicy?: GroupAutonomyPolicy;
    readonly escalationRedLines?: readonly string[];
  },
  nextCwd: string,
  cwdChangedWithExtraDirs: boolean,
): Record<string, unknown> | undefined {
  const shouldUpdate =
    patch.extraDirs !== undefined || cwdChangedWithExtraDirs ||
    patch.avatar !== undefined || patch.avatarColor !== undefined ||
    patch.autonomyPolicy !== undefined || patch.escalationRedLines !== undefined;
  if (!shouldUpdate) return existingMeta;
  const nextMeta: Record<string, unknown> = { ...(existingMeta ?? {}) };
  if (patch.extraDirs !== undefined || cwdChangedWithExtraDirs) {
    const rawExtraDirs = patch.extraDirs !== undefined ? patch.extraDirs : readExistingExtraDirs(existingMeta);
    const normalized = normalizeExtraDirs(rawExtraDirs, nextCwd);
    if (normalized.length > 0) nextMeta.extraDirs = normalized;
    else delete nextMeta.extraDirs;
  }
  if (patch.avatar !== undefined) {
    if (patch.avatar === null) delete nextMeta.avatar;
    else nextMeta.avatar = patch.avatar;
  }
  if (patch.avatarColor !== undefined) {
    if (patch.avatarColor === null) delete nextMeta.avatarColor;
    else nextMeta.avatarColor = patch.avatarColor;
  }
  applyAutonomyMetaPatch(nextMeta, patch);
  return Object.keys(nextMeta).length > 0 ? nextMeta : undefined;
}

export class ConversationMemberStore {
  readonly #store: DaemonSqliteStore;

  constructor(store: DaemonSqliteStore) {
    this.#store = store;
  }

  assertGroupConversation(conversationId: string): ConversationRecord {
    const existing = this.#store.getConversation(conversationId);
    if (!existing) {
      throw new GroupSettingsError(404, 'NOT_FOUND', `Conversation not found: ${conversationId}`);
    }
    if (existing.kind !== 'group') {
      throw new GroupSettingsError(400, 'BAD_REQUEST', `Conversation ${conversationId} is not a group conversation.`);
    }
    return existing;
  }

  updateGroupSettings(
    conversationId: string,
    patch: {
      readonly title?: string;
      readonly replyMode?: GroupReplyMode;
      readonly cwd?: string;
      readonly extraDirs?: readonly string[];
      readonly avatar?: string | null;
      readonly avatarColor?: AvatarHue | null;
      readonly autonomyPolicy?: GroupAutonomyPolicy;
      readonly escalationRedLines?: readonly string[];
    },
  ): ConversationRecord {
    return this.#store.withTransaction(() => {
      const existing = this.assertGroupConversation(conversationId);
      const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
      if (nextTitle.length === 0) {
        throw new GroupSettingsError(400, 'VALIDATION_ERROR', 'Group title cannot be empty.');
      }
      const nextCwd = patch.cwd !== undefined ? patch.cwd.trim() : existing.cwd;
      if (nextCwd.length === 0) {
        throw new GroupSettingsError(400, 'VALIDATION_ERROR', 'Group working directory cannot be empty.');
      }
      const nextReplyMode = patch.replyMode ?? existing.replyMode;
      const cwdChangedWithExtraDirs = nextCwd !== existing.cwd && existing.meta?.extraDirs !== undefined;
      const nextMeta = buildNextGroupMeta(existing.meta, patch, nextCwd, cwdChangedWithExtraDirs);
      const metaJson = serializeConversationMeta(nextMeta);
      const now = new Date().toISOString();
      this.#store.db
        .prepare('UPDATE conversations SET title = ?, reply_mode = ?, cwd = ?, meta_json = ?, updated_at = ? WHERE id = ?')
        .run(nextTitle, nextReplyMode, nextCwd, metaJson, now, conversationId);
      return this.#store.getConversation(conversationId)!;
    });
  }

  addMember(
    conversationId: string,
    input: AddMemberStoreInput,
  ): { readonly conversation: ConversationRecord; readonly added: boolean } {
    return this.#store.withTransaction(() => {
      const existing = this.assertGroupConversation(conversationId);
      const current = existing.members.find((m) => m.partnerId === input.partnerId);
      if (current) return this.#handleExistingAdd(existing, current, input.role);
      const role: MemberRole = input.role ?? 'specialist';
      const now = new Date().toISOString();
      if (role === 'lead') this.#demoteAllLeads(conversationId);
      const pos = computeNextPosition(existing.members);
      this.#store.db
        .prepare(
          'INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES (?, ?, ?, ?, ?, 0)',
        )
        .run(conversationId, input.partnerId, input.harness, role, pos);
      this.#store.touchConversation(conversationId, now);
      return { conversation: this.#store.getConversation(conversationId)!, added: true };
    });
  }

  updateMember(
    conversationId: string,
    partnerId: string,
    patch: UpdateMemberStoreInput,
  ): { readonly conversation: ConversationRecord; readonly harnessChanged: boolean } {
    return this.#store.withTransaction(() => {
      const existing = this.assertGroupConversation(conversationId);
      const target = this.#requireMember(existing, partnerId);
      const harnessChanged = patch.harness !== undefined && patch.harness !== target.harness;
      if (patch.harness !== undefined) {
        this.#store.db
          .prepare('UPDATE conversation_members SET harness = ? WHERE conversation_id = ? AND partner_id = ?')
          .run(patch.harness, conversationId, partnerId);
      }
      if (patch.role !== undefined) this.#applyRoleUpdate(existing, target, patch.role);
      this.#store.touchConversation(conversationId, new Date().toISOString());
      return { conversation: this.#store.getConversation(conversationId)!, harnessChanged };
    });
  }

  removeMember(conversationId: string, partnerId: string): ConversationRecord {
    return this.#store.withTransaction(() => {
      const existing = this.assertGroupConversation(conversationId);
      const target = this.#requireMember(existing, partnerId);
      if (existing.members.length <= 1) {
        throw new GroupSettingsError(
          400,
          'LAST_MEMBER_FORBIDDEN',
          'Cannot remove the last remaining member of a group conversation.',
        );
      }
      this.#store.db
        .prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND partner_id = ?')
        .run(conversationId, partnerId);
      const remaining = existing.members.filter((m) => m.partnerId !== partnerId);
      if (target.role === 'lead' && !remaining.some((m) => m.role === 'lead')) {
        const successor = pickLowestPositionMember(remaining);
        if (successor) this.#setMemberRole(conversationId, successor.partnerId, 'lead');
      }
      this.#store.touchConversation(conversationId, new Date().toISOString());
      return this.#store.getConversation(conversationId)!;
    });
  }

  removePartnerFromAllConversations(partnerId: string): ConversationRecord[] {
    return this.#store.withTransaction(() => {
      const rows = this.#store.db
        .prepare('SELECT DISTINCT conversation_id FROM conversation_members WHERE partner_id = ?')
        .all(partnerId) as Array<{ conversation_id?: unknown }>;
      const conversationIds = rows.map((r) => String(r.conversation_id ?? '')).filter(Boolean);
      if (conversationIds.length === 0) return [];
      this.#store.db.prepare('DELETE FROM conversation_members WHERE partner_id = ?').run(partnerId);
      const now = new Date().toISOString();
      const updated: ConversationRecord[] = [];
      for (const conversationId of conversationIds) {
        const conv = this.#store.getConversation(conversationId);
        if (!conv) continue;
        if (conv.kind === 'group' && conv.members.length >= 1 && !conv.members.some((m) => m.role === 'lead')) {
          const successor =
            conv.members.find((m) => m.partnerId === 'lead-orchestrator') ?? pickLowestPositionMember(conv.members);
          if (successor) this.#setMemberRole(conversationId, successor.partnerId, 'lead');
        }
        this.#store.touchConversation(conversationId, now);
        const next = this.#store.getConversation(conversationId);
        if (next) updated.push(next);
      }
      return updated;
    });
  }

  #handleExistingAdd(
    existing: ConversationRecord,
    current: ConversationMemberRecord,
    requestedRole?: MemberRole,
  ): { readonly conversation: ConversationRecord; readonly added: boolean } {
    if (requestedRole === 'lead' && current.role !== 'lead') {
      this.#demoteAllLeads(existing.id);
      this.#setMemberRole(existing.id, current.partnerId, 'lead');
      this.#store.touchConversation(existing.id, new Date().toISOString());
      return { conversation: this.#store.getConversation(existing.id)!, added: false };
    }
    return { conversation: existing, added: false };
  }

  #applyRoleUpdate(existing: ConversationRecord, target: ConversationMemberRecord, nextRole: MemberRole): void {
    if (nextRole === 'lead') {
      this.#demoteAllLeads(existing.id);
      this.#setMemberRole(existing.id, target.partnerId, 'lead');
      return;
    }
    this.#setMemberRole(existing.id, target.partnerId, 'specialist');
    const others = existing.members.filter((m) => m.partnerId !== target.partnerId);
    if (others.length > 0 && !others.some((m) => m.role === 'lead')) {
      const successor = pickLowestPositionMember(others);
      if (successor) this.#setMemberRole(existing.id, successor.partnerId, 'lead');
    }
  }

  #requireMember(conversation: ConversationRecord, partnerId: string): ConversationMemberRecord {
    const member = conversation.members.find((m) => m.partnerId === partnerId);
    if (!member) {
      throw new GroupSettingsError(
        404,
        'NOT_FOUND',
        `Member not found in conversation ${conversation.id}: ${partnerId}`,
      );
    }
    return member;
  }

  #demoteAllLeads(conversationId: string): void {
    this.#store.db
      .prepare("UPDATE conversation_members SET role = 'specialist' WHERE conversation_id = ? AND role = 'lead'")
      .run(conversationId);
  }

  #setMemberRole(conversationId: string, partnerId: string, role: MemberRole): void {
    this.#store.db
      .prepare('UPDATE conversation_members SET role = ? WHERE conversation_id = ? AND partner_id = ?')
      .run(role, conversationId, partnerId);
  }
}
