/**
 * Purpose: Native first-class real CLI source-session conversation materializer and disk-transcript synchronizer.
 * Context: Implements Track T87 openSourceSession by binding a hidden 1:1 DM directly to an externalSessionId without mutating the parent group.
 * Exports/Usage: Export SourceSessionOpenerService and SourceSessionOpenerServiceOptions from './source-session-opener.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./session-pool.ts.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { EpochStore } from '../blackboard/epoch-store.ts';
import type {
  ChatMessageRecord,
  ConversationMemberRecord,
  ConversationRecord,
  ConversationRuntimeConfig,
  DaemonSourceSessionFacade,
  MessageTrajectoryRef,
  OpenSourceSessionInput,
  OpenSourceSessionResult,
  RegisteredPartnerRecord,
  SessionTrajectoryTurn,
  SourceSessionTrajectoryReader,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { buildProcessSummary, TrajectoryCacheReader } from '../imports/trajectory-cache-reader.ts';
import type { ImportSourceRoots } from '../imports/types.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { PartnerSessionPool, PooledScopeSession } from './session-pool.ts';

export interface SourceSessionOpenerServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly epochStore: EpochStore;
  readonly emitConversationUpserted: (conversation: ConversationRecord) => void;
  readonly defaultHarnessProvider?: () => HarnessId;
  readonly importSourceRoots?: ImportSourceRoots;
  readonly trajectoryReader?: SourceSessionTrajectoryReader;
}

interface ResolvedGroupPartner {
  readonly group: ConversationRecord;
  readonly threadId: string | null;
  readonly member: ConversationMemberRecord | undefined;
  readonly partner: RegisteredPartnerRecord | undefined;
  readonly partnerId: string;
}

interface ResolvedSourceSessionTarget {
  readonly externalSessionId: string;
  readonly harness: HarnessId;
  readonly agyAccountId: string | undefined;
  readonly clickedMessage: ChatMessageRecord | undefined;
  readonly ref: Partial<MessageTrajectoryRef> | undefined;
  readonly isHistorical: boolean;
  readonly persistedRuntimeSha: string;
  readonly persistedLaunchCommand: import('@multiagent/agent-bridge/contracts').HarnessLaunchCommand | undefined;
}

function httpError(statusCode: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode, status: statusCode, code });
}

function buildInheritedRuntimeConfig(
  groupConfig: ConversationRuntimeConfig,
  harness: HarnessId,
): ConversationRuntimeConfig {
  const sameHarness = !groupConfig.harness || groupConfig.harness === harness;
  return {
    ...groupConfig,
    harness,
    ...(sameHarness ? {} : { modelOverride: undefined }),
  };
}

const SYNTHETIC_TOOL_ONLY_RE = /^\[Executed \d+ tool steps?\]$/i;
const INJECTED_SYSTEM_TAG_RE =
  /\n*<(?:group_blackboard|companion_brief|perceived_intent|epoch_handoff|group_affairs|group_affairs_delta|requested_skills|workspace_roster)\b[^>]*>[\s\S]*?<\/(?:group_blackboard|companion_brief|perceived_intent|epoch_handoff|group_affairs|group_affairs_delta|requested_skills|workspace_roster)>\s*/gi;

export function stripInjectedPromptBlocks(raw: string): string {
  const cleaned = raw.replace(INJECTED_SYSTEM_TAG_RE, '\n\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || raw.trim();
}

export function sanitizeSyncedPartnerContent(raw: string, turn: SessionTrajectoryTurn): string {
  const trimmed = raw.trim();
  if (SYNTHETIC_TOOL_ONLY_RE.test(trimmed) && (turn.trajectory?.toolCalls?.length ?? 0) > 0) return '';
  return raw;
}

function hasPartnerTurnPayload(turn: SessionTrajectoryTurn): boolean {
  if (turn.content.trim().length > 0) return true;
  if ((turn.trajectory?.toolCalls?.length ?? 0) > 0) return true;
  return Boolean(turn.trajectory?.thinking?.trim());
}

function buildPartnerTurnMeta(
  aKey: string,
  turn: SessionTrajectoryTurn,
  harness: HarnessId,
  externalSessionId: string,
  agyAccountId?: string,
): Record<string, unknown> {
  return {
    sourceTurnKey: aKey,
    sourceSynced: true,
    ...(turn.trajectory ? { trajectory: turn.trajectory, processSummary: buildProcessSummary(turn.trajectory) } : {}),
    trajectoryRef: {
      harness,
      externalSessionId,
      turnId: turn.turnId ?? aKey,
      ...(agyAccountId ? { agyAccountId } : {}),
    },
  };
}

function findUnconsumedMatchingMessage(
  existingMessages: readonly ChatMessageRecord[],
  consumedIds: Set<string>,
  senderKind: 'user' | 'partner',
  trimmedText: string,
  minTurnIndex: number,
): boolean {
  if (!trimmedText) return false;
  let kindIdx = 0;
  for (const msg of existingMessages) {
    if (msg.senderKind !== senderKind) continue;
    const currentIdx = kindIdx;
    kindIdx += 1;
    if (currentIdx < minTurnIndex || consumedIds.has(msg.id)) continue;
    if (msg.content.trim() === trimmedText) {
      consumedIds.add(msg.id);
      return true;
    }
  }
  return false;
}

function collectExistingSyncState(messages: readonly ChatMessageRecord[]) {
  const existingKeys = new Set<string>();
  const existingTurnIds = new Set<string>();
  for (const msg of messages) {
    const k = msg.meta?.sourceTurnKey;
    if (typeof k === 'string' && k) existingKeys.add(k);
    if (msg.turnId) existingTurnIds.add(msg.turnId);
  }
  return { existingKeys, existingTurnIds, consumedIds: new Set<string>() };
}

function syncTranscriptTurns(input: {
  store: DaemonSqliteStore;
  conversationId: string;
  partnerId: string;
  harness: HarnessId;
  externalSessionId: string;
  agyAccountId?: string;
  turns: readonly SessionTrajectoryTurn[];
}): number {
  if (input.turns.length === 0) return 0;
  const existingMessages = input.store.listMessages({ conversationId: input.conversationId, threadId: null, limit: 1_000 });
  const { existingKeys, existingTurnIds, consumedIds } = collectExistingSyncState(existingMessages);
  let syncedCount = 0;
  input.store.withTransaction(() => {
    let nextSeq = input.store.getLatestStreamSeq();
    for (let idx = 0; idx < input.turns.length; idx += 1) {
      const turn = input.turns[idx];
      const uKey = `${input.externalSessionId}:${idx}:user`;
      const rawUser = turn.userText?.trim() ?? '';
      const cleanUser = rawUser ? stripInjectedPromptBlocks(rawUser) : '';
      if (cleanUser && !existingKeys.has(uKey) && !findUnconsumedMatchingMessage(existingMessages, consumedIds, 'user', cleanUser, idx)) {
        nextSeq += 1;
        const userMeta: Record<string, unknown> = { sourceTurnKey: uKey, sourceSynced: true, ...(cleanUser !== rawUser ? { rawPrompt: rawUser } : {}) };
        input.store.appendMessage({ streamSeq: nextSeq, conversationId: input.conversationId, threadId: null, senderKind: 'user', senderId: 'user', content: cleanUser, meta: userMeta, createdAt: turn.createdAt || new Date().toISOString() });
        existingKeys.add(uKey);
        syncedCount += 1;
      }
      const aKey = `${input.externalSessionId}:${idx}:partner`;
      const partnerContent = sanitizeSyncedPartnerContent(turn.content || '', turn);
      const dupPartner = Boolean(turn.turnId && existingTurnIds.has(turn.turnId)) || findUnconsumedMatchingMessage(existingMessages, consumedIds, 'partner', partnerContent.trim(), idx);
      if (hasPartnerTurnPayload(turn) && !existingKeys.has(aKey) && !dupPartner) {
        nextSeq += 1;
        input.store.appendMessage({ streamSeq: nextSeq, conversationId: input.conversationId, threadId: null, senderKind: 'partner', senderId: input.partnerId, content: partnerContent, ...(turn.turnId ? { turnId: turn.turnId } : {}), meta: buildPartnerTurnMeta(aKey, turn, input.harness, input.externalSessionId, input.agyAccountId), createdAt: turn.createdAt || new Date().toISOString() });
        existingKeys.add(aKey);
        if (turn.turnId) existingTurnIds.add(turn.turnId);
        syncedCount += 1;
      }
    }
  });
  return syncedCount;
}

function resolveTargetMessageId(
  messages: readonly ChatMessageRecord[],
  clickedMessage: ChatMessageRecord | undefined,
  ref: Partial<MessageTrajectoryRef> | undefined,
): string | null {
  const partnerMsgs = messages.filter((m) => m.senderKind === 'partner');
  if (partnerMsgs.length === 0) return null;
  const targetTurnId = ref?.turnId?.trim() || clickedMessage?.turnId?.trim();
  if (targetTurnId) {
    const byTurn = partnerMsgs.find((m) => {
      const mRef = m.meta?.trajectoryRef as Partial<MessageTrajectoryRef> | undefined;
      return m.turnId === targetTurnId || mRef?.turnId === targetTurnId;
    });
    if (byTurn) return byTurn.id;
  }
  const clickedContent = clickedMessage?.content.trim();
  if (clickedContent) {
    const byContent = partnerMsgs.find((m) => m.content.trim() === clickedContent);
    if (byContent) return byContent.id;
  }
  return partnerMsgs.at(-1)?.id ?? null;
}

export class SourceSessionOpenerService implements DaemonSourceSessionFacade {
  readonly #opts: SourceSessionOpenerServiceOptions;
  readonly #defaultReader: SourceSessionTrajectoryReader;

  constructor(options: SourceSessionOpenerServiceOptions) {
    this.#opts = options;
    const roots = options.importSourceRoots
      ? { ...options.importSourceRoots, stateDir: options.importSourceRoots.stateDir ?? options.sessionPool.stateDir }
      : { stateDir: options.sessionPool.stateDir };
    this.#defaultReader = options.trajectoryReader ?? new TrajectoryCacheReader({ roots });
  }

  async openSourceSession(
    input: OpenSourceSessionInput,
    trajectoryReader?: SourceSessionTrajectoryReader,
  ): Promise<OpenSourceSessionResult> {
    const target = this.#resolveGroupAndPartner(input);
    const resolved = this.#resolveSourceTarget(target, input);
    const sessionConv = this.#ensureSourceConversation(target, resolved);
    await this.#bindScopeAndEvictIdle(target, resolved, sessionConv.id);
    const reader = trajectoryReader ?? this.#defaultReader;
    const transcript = reader.readSessionTrajectory({ harness: resolved.harness, externalSessionId: resolved.externalSessionId });
    const syncedCount = syncTranscriptTurns({
      store: this.#opts.store,
      conversationId: sessionConv.id,
      partnerId: target.partnerId,
      harness: resolved.harness,
      externalSessionId: resolved.externalSessionId,
      agyAccountId: resolved.agyAccountId,
      turns: transcript.turns,
    });
    const allMessages = this.#opts.store.listMessages({ conversationId: sessionConv.id, threadId: null, limit: 1_000 });
    const targetMessageId = resolveTargetMessageId(allMessages, resolved.clickedMessage, resolved.ref);
    const latestConv = this.#opts.store.getConversation(sessionConv.id) ?? sessionConv;
    this.#opts.emitConversationUpserted(latestConv);
    return {
      conversation: latestConv,
      targetMessageId,
      syncedCount,
      externalSessionId: resolved.externalSessionId,
      isHistorical: resolved.isHistorical,
    };
  }

  #resolveGroupAndPartner(input: OpenSourceSessionInput): ResolvedGroupPartner {
    const group = this.#opts.store.getConversation(input.groupId);
    if (!group) throw httpError(404, 'NOT_FOUND', `Conversation not found: ${input.groupId}`);
    const threadId = input.threadId?.trim() || null;
    if (threadId !== null) {
      const thread = this.#opts.store.getThread(threadId);
      if (!thread || thread.conversationId !== group.id) {
        throw httpError(404, 'NOT_FOUND', `Thread ${threadId} not found in conversation ${group.id}`);
      }
    }
    const canonical = canonicalizePartnerId(input.partnerId);
    const member = group.members.find((m) => m.partnerId === canonical || m.partnerId === input.partnerId);
    const partner = this.#opts.store.getPartner(canonical) ?? this.#opts.store.getPartner(input.partnerId);
    if (!member && !partner) throw httpError(404, 'NOT_FOUND', `Partner not found: ${input.partnerId}`);
    return { group, threadId, member, partner, partnerId: member?.partnerId ?? partner!.partnerId };
  }

  #findLivePooledSession(groupId: string, threadId: string | null, partnerId: string): PooledScopeSession | undefined {
    const expectedKey = buildScopeKey(groupId, threadId, partnerId);
    return this.#opts.sessionPool
      .listConversationSessions(groupId)
      .find((s) => s.scopeKey === expectedKey || (s.threadId === threadId && s.partnerId === partnerId));
  }

  #resolveSourceTarget(target: ResolvedGroupPartner, input: OpenSourceSessionInput): ResolvedSourceSessionTarget {
    const clickedMessage = input.messageId ? this.#opts.store.getMessageById(input.messageId) : undefined;
    const ref = clickedMessage?.meta?.trajectoryRef as Partial<MessageTrajectoryRef> | undefined;
    const livePooled = this.#findLivePooledSession(target.group.id, target.threadId, target.partnerId);
    const persisted = this.#opts.store.getPartnerScopeSession(target.group.id, target.threadId, target.partnerId);
    const activeEpoch = this.#opts.epochStore.getActiveEpoch(target.group.id, target.partnerId);
    const externalSessionId =
      input.externalSessionId?.trim() ||
      ref?.externalSessionId?.trim() ||
      livePooled?.handle.externalSessionId?.trim() ||
      persisted?.externalSessionId?.trim() ||
      activeEpoch?.externalSessionId?.trim() ||
      '';
    if (!externalSessionId) {
      throw httpError(404, 'SOURCE_SESSION_NOT_FOUND', '该消息尚未关联底层 CLI 会话，无法打开原始会话。');
    }
    const currentGroupExtId =
      livePooled?.handle.externalSessionId?.trim() ||
      persisted?.externalSessionId?.trim() ||
      activeEpoch?.externalSessionId?.trim() ||
      null;
    const harness: HarnessId =
      input.harness ??
      ref?.harness ??
      livePooled?.harness ??
      persisted?.harness ??
      (activeEpoch?.harness as HarnessId | null) ??
      target.member?.harness ??
      target.partner?.defaultHarness ??
      this.#opts.defaultHarnessProvider?.() ??
      'agy';
    const agyAccountId =
      ref?.agyAccountId?.trim() || livePooled?.agyAccountId?.trim() || persisted?.agyAccountId?.trim() || undefined;
    return {
      externalSessionId,
      harness,
      agyAccountId,
      clickedMessage,
      ref,
      isHistorical: Boolean(currentGroupExtId && externalSessionId !== currentGroupExtId),
      persistedRuntimeSha: persisted?.runtimeEpochSha256 ?? '',
      persistedLaunchCommand: persisted?.launchCommand ?? undefined,
    };
  }

  #refreshExistingSourceMeta(existing: ConversationRecord, group: ConversationRecord): ConversationRecord {
    const patchMeta: Record<string, unknown> = {};
    if (existing.meta?.sourceGroupTitle !== group.title) patchMeta.sourceGroupTitle = group.title;
    const groupExtraDirs = Array.isArray(group.meta?.extraDirs) ? group.meta.extraDirs : null;
    if (JSON.stringify(existing.meta?.extraDirs ?? null) !== JSON.stringify(groupExtraDirs)) {
      patchMeta.extraDirs = groupExtraDirs;
    }
    return Object.keys(patchMeta).length > 0 ? this.#opts.store.updateConversation(existing.id, { meta: patchMeta }) : existing;
  }

  #ensureSourceConversation(target: ResolvedGroupPartner, resolved: ResolvedSourceSessionTarget): ConversationRecord {
    const existing = this.#opts.store
      .listConversations()
      .find((c) => c.trashedAt === null && c.meta?.sourceGroupId === target.group.id && c.meta?.sourceSessionExternalId === resolved.externalSessionId);
    if (existing) return this.#refreshExistingSourceMeta(existing, target.group);
    const id = `conv_${randomUUID()}`;
    const now = new Date().toISOString();
    const meta: Record<string, unknown> = {
      ...(Array.isArray(target.group.meta?.extraDirs) ? { extraDirs: target.group.meta.extraDirs } : {}),
      sourceGroupId: target.group.id, sourceGroupTitle: target.group.title, sourcePartnerId: target.partnerId,
      sourceSessionExternalId: resolved.externalSessionId, sourceSessionHarness: resolved.harness,
      ...(resolved.agyAccountId ? { sourceAgyAccountId: resolved.agyAccountId } : {}),
      hiddenInSidebar: true,
    };
    this.#opts.store.createConversation({
      id, kind: 'dm', title: target.partner?.name?.trim() || target.partnerId, replyMode: 'all', cwd: target.group.cwd, keepAlive: true,
      members: [{ conversationId: id, partnerId: target.partnerId, harness: resolved.harness, role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta, archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });
    if (target.group.runtimeConfig) {
      this.#opts.store.upsertConversationRuntimeConfig(id, buildInheritedRuntimeConfig(target.group.runtimeConfig, resolved.harness));
    }
    return this.#opts.store.getConversation(id)!;
  }

  async #bindScopeAndEvictIdle(
    target: ResolvedGroupPartner,
    resolved: ResolvedSourceSessionTarget,
    sessionConvId: string,
  ): Promise<void> {
    const scopeKey = buildScopeKey(sessionConvId, null, target.partnerId);
    const existingScope = this.#opts.store.getPartnerScopeSession(sessionConvId, null, target.partnerId);
    this.#opts.store.upsertPartnerScopeSession({
      scopeKey,
      conversationId: sessionConvId,
      threadId: null,
      partnerId: target.partnerId,
      harness: resolved.harness,
      daemonSessionId: existingScope?.daemonSessionId || `source_${randomUUID()}`,
      externalSessionId: resolved.externalSessionId,
      agyAccountId: resolved.agyAccountId ?? null,
      runtimeEpochSha256: existingScope?.runtimeEpochSha256 ?? '',
      launchCommand: existingScope?.launchCommand ?? resolved.persistedLaunchCommand,
      updatedAt: new Date().toISOString(),
    });
    await this.#opts.sessionPool.closeIdleSessionsByExternalId(resolved.externalSessionId, scopeKey);
  }
}
