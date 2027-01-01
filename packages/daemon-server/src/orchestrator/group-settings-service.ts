/**
 * Purpose: Orchestration service for Track T36 group settings and membership management.
 * Context: Coordinates ConversationMemberStore mutations, partner lookup, session cleanup, and conversation_upserted SSE broadcasts.
 * Exports/Usage: Export GroupSettingsService and GroupSettingsServiceOptions from './orchestrator/group-settings-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/conversation-member-store.ts, and ./session-pool.ts.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { z } from 'zod';
import {
  AddGroupMemberInputSchema,
  GroupSettingsError,
  UpdateGroupMemberInputSchema,
  UpdateGroupSettingsInputSchema,
  syncConversationNotificationMeta,
  type AddGroupMemberInput,
  type ConversationRecord,
  type DaemonGroupSettingsFacade,
  type RegisteredPartnerRecord,
  type UpdateGroupMemberInput,
  type UpdateGroupSettingsInput,
} from '../contracts.ts';
import { ConversationMemberStore } from '../db/conversation-member-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { MediaService } from '../media/media-service.ts';
import { ensureBuiltInPartnerRecord, inferHarnessFromPartnerAlias } from './conversation-runtime-helpers.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import { isPooledSessionIdle } from './scope-session-lifecycle.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface GroupSettingsServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly mediaService?: MediaService;
  readonly reloadPartners: () => Promise<RegisteredPartnerRecord[]>;
  readonly emitConversationUpserted: (conversation: ConversationRecord) => void;
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const msg = result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
  throw new GroupSettingsError(400, 'VALIDATION_ERROR', msg);
}

function readExtraDirs(conv: ConversationRecord): readonly string[] {
  const raw = conv.meta?.extraDirs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function didDirectoriesChange(before: ConversationRecord, updated: ConversationRecord): boolean {
  if (before.cwd !== updated.cwd) return true;
  const prevDirs = readExtraDirs(before);
  const nextDirs = readExtraDirs(updated);
  if (prevDirs.length !== nextDirs.length) return true;
  return prevDirs.some((dir, idx) => dir !== nextDirs[idx]);
}

export class GroupSettingsService implements DaemonGroupSettingsFacade {
  readonly #store: DaemonSqliteStore;
  readonly #memberStore: ConversationMemberStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #mediaService?: MediaService;
  readonly #reloadPartners: () => Promise<RegisteredPartnerRecord[]>;
  readonly #emitConversationUpserted: (conversation: ConversationRecord) => void;

  constructor(options: GroupSettingsServiceOptions) {
    this.#store = options.store;
    this.#memberStore = new ConversationMemberStore(options.store);
    this.#sessionPool = options.sessionPool;
    this.#mediaService = options.mediaService;
    this.#reloadPartners = options.reloadPartners;
    this.#emitConversationUpserted = options.emitConversationUpserted;
  }

  async updateGroupSettings(conversationId: string, input: UpdateGroupSettingsInput): Promise<ConversationRecord> {
    const parsed = parseInput(UpdateGroupSettingsInputSchema, input);
    const before = this.#memberStore.assertGroupConversation(conversationId);
    const { notifications, ...memberPatch } = parsed;
    const hasMemberPatch = Object.values(memberPatch).some((v) => v !== undefined);
    let updated = hasMemberPatch ? this.#memberStore.updateGroupSettings(conversationId, memberPatch) : before;
    if (notifications !== undefined) {
      const syncedMeta = syncConversationNotificationMeta(updated.meta, { notifications });
      updated = this.#store.updateConversation(conversationId, { meta: syncedMeta });
    }
    const avatarVal = typeof updated.meta?.avatar === 'string' ? updated.meta.avatar : null;
    this.#mediaService?.syncGroupAvatarRef(conversationId, avatarVal);
    if (didDirectoriesChange(before, updated)) {
      await this.#sessionPool.closeConversationSessions(conversationId);
    }
    this.#emitConversationUpserted(updated);
    return updated;
  }

  async addGroupMember(conversationId: string, input: AddGroupMemberInput): Promise<ConversationRecord> {
    const parsed = parseInput(AddGroupMemberInputSchema, input);
    this.#memberStore.assertGroupConversation(conversationId);
    const resolved = await this.#resolvePartnerForAdd(parsed.partnerId, parsed.harness);
    const { conversation } = this.#memberStore.addMember(conversationId, {
      partnerId: resolved.partnerId,
      harness: resolved.harness,
      ...(parsed.role ? { role: parsed.role } : {}),
    });
    this.#emitConversationUpserted(conversation);
    return conversation;
  }

  async updateGroupMember(
    conversationId: string,
    partnerId: string,
    input: UpdateGroupMemberInput,
  ): Promise<ConversationRecord> {
    const parsed = parseInput(UpdateGroupMemberInputSchema, input);
    const resolvedId = this.#resolveExistingMemberId(conversationId, partnerId);
    const { conversation, harnessChanged } = this.#memberStore.updateMember(conversationId, resolvedId, parsed);
    if (harnessChanged) await this.#closeMemberSessionsBestEffort(conversationId, resolvedId, true);
    this.#emitConversationUpserted(conversation);
    return conversation;
  }

  async removeGroupMember(conversationId: string, partnerId: string): Promise<ConversationRecord> {
    const resolvedId = this.#resolveExistingMemberId(conversationId, partnerId);
    const updated = this.#memberStore.removeMember(conversationId, resolvedId);
    this.#sessionPool.blackboardStore.deleteCursor(conversationId, resolvedId);
    await this.#closeMemberSessionsBestEffort(conversationId, resolvedId);
    this.#emitConversationUpserted(updated);
    return updated;
  }

  #resolveExistingMemberId(conversationId: string, rawPartnerId: string): string {
    const conv = this.#memberStore.assertGroupConversation(conversationId);
    if (conv.members.some((m) => m.partnerId === rawPartnerId)) return rawPartnerId;
    return canonicalizePartnerId(rawPartnerId);
  }

  async #resolvePartnerForAdd(
    rawPartnerId: string,
    preferredHarness?: HarnessId,
  ): Promise<{ readonly partnerId: string; readonly harness: HarnessId }> {
    const canonicalId = canonicalizePartnerId(rawPartnerId);
    let partner = this.#store.getPartner(canonicalId);
    if (!partner) {
      await this.#reloadPartners();
      partner = this.#store.getPartner(canonicalId);
    }
    if (!partner && canonicalId === 'default') {
      partner = ensureBuiltInPartnerRecord(this.#store, rawPartnerId, preferredHarness);
    }
    if (!partner) {
      throw new GroupSettingsError(404, 'NOT_FOUND', `Partner not found: ${rawPartnerId}`);
    }
    if (partner.guideOnly === true || partner.internalOnly || partner.partnerId === 'memory-curator') {
      throw new GroupSettingsError(
        400,
        'PARTNER_GUIDE_ONLY',
        `Partner "${partner.partnerId}" is guideOnly and cannot be added to a group conversation.`,
      );
    }
    const harness = preferredHarness ?? inferHarnessFromPartnerAlias(rawPartnerId) ?? partner.defaultHarness;
    return { partnerId: canonicalId, harness };
  }

  async #closeMemberSessionsBestEffort(conversationId: string, partnerId: string, idleOnly = false): Promise<void> {
    const active = this.#sessionPool
      .listConversationSessions(conversationId)
      .filter((s) => s.partnerId === partnerId && (!idleOnly || isPooledSessionIdle(s)));
    for (const session of active) {
      try {
        await this.#sessionPool.closeScopeSession(session.scopeKey);
      } catch {
        // Best-effort cleanup; member persistence must remain authoritative.
      }
    }
  }
}
