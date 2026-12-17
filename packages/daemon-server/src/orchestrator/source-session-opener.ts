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
import { dt } from '../i18n/index.ts';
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

interface ExistingSyncState {
  readonly existingKeys: Set<string>;
  readonly existingTurnIds: Set<string>;
  readonly keyIndexMap: Map<string, number>;
  readonly turnIdIndexMap: Map<string, number>;
  readonly consumedIds: Set<string>;
}

function findUnconsumedMatchingMessage(
  existingMessages: readonly ChatMessageRecord[],
  consumedIds: Set<string>,
  senderKind: 'user' | 'partner',
  trimmedText: string,
  startMsgIndex: number,
): number {
  if (!trimmedText) return -1;
  for (let i = Math.max(0, startMsgIndex); i < existingMessages.length; i += 1) {
    const msg = existingMessages[i];
    if (msg.senderKind !== senderKind || consumedIds.has(msg.id)) continue;
    if (msg.content.trim() === trimmedText) {
      consumedIds.add(msg.id);
      return i;
    }
  }
  return -1;
}

function collectExistingSyncState(messages: readonly ChatMessageRecord[]): ExistingSyncState {
  const existingKeys = new Set<string>();
  const existingTurnIds = new Set<string>();
  const keyIndexMap = new Map<string, number>();
  const turnIdIndexMap = new Map<string, number>();
  const consumedIds = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const k = msg.meta?.sourceTurnKey;
    if (typeof k === 'string' && k) {
      existingKeys.add(k);
      keyIndexMap.set(k, i);
      consumedIds.add(msg.id);
    }
    if (msg.turnId) {
      existingTurnIds.add(msg.turnId);
      turnIdIndexMap.set(msg.turnId, i);
    }
  }
  return { existingKeys, existingTurnIds, keyIndexMap, turnIdIndexMap, consumedIds };
}

interface SyncTurnsCursor {
  nextSeq: number;
  syncedCount: number;
  userMsgIdx: number;
  partnerMsgIdx: number;
}

function syncSingleUserTurn(
  store: DaemonSqliteStore,
  conversationId: string,
  uKey: string,
  turn: SessionTrajectoryTurn,
  existingMessages: readonly ChatMessageRecord[],
  state: ExistingSyncState,
  cursor: SyncTurnsCursor,
): void {
  const existingIdx = state.keyIndexMap.get(uKey);
  if (existingIdx !== undefined) {
    cursor.userMsgIdx = Math.max(cursor.userMsgIdx, existingIdx + 1);
    return;
  }
  const rawUser = turn.userText?.trim() ?? '';
  const cleanUser = rawUser ? stripInjectedPromptBlocks(rawUser) : '';
  if (!cleanUser) return;
  const matchedIdx = findUnconsumedMatchingMessage(existingMessages, state.consumedIds, 'user', cleanUser, cursor.userMsgIdx);
  if (matchedIdx >= 0) {
    cursor.userMsgIdx = matchedIdx + 1;
    return;
  }
  cursor.nextSeq += 1;
  const userMeta: Record<string, unknown> = { sourceTurnKey: uKey, sourceSynced: true, ...(cleanUser !== rawUser ? { rawPrompt: rawUser } : {}) };
  store.appendMessage({ streamSeq: cursor.nextSeq, conversationId, threadId: null, senderKind: 'user', senderId: 'user', content: cleanUser, meta: userMeta, createdAt: turn.createdAt || new Date().toISOString() });
  state.existingKeys.add(uKey);
  cursor.syncedCount += 1;
}

function syncSinglePartnerTurn(
  input: { store: DaemonSqliteStore; conversationId: string; partnerId: string; harness: HarnessId; externalSessionId: string; agyAccountId?: string },
  aKey: string,
  turn: SessionTrajectoryTurn,
  existingMessages: readonly ChatMessageRecord[],
  state: ExistingSyncState,
  cursor: SyncTurnsCursor,
): void {
  const existingIdx = state.keyIndexMap.get(aKey) ?? (turn.turnId ? state.turnIdIndexMap.get(turn.turnId) : undefined);
  if (existingIdx !== undefined) {
    state.consumedIds.add(existingMessages[existingIdx].id);
    cursor.partnerMsgIdx = Math.max(cursor.partnerMsgIdx, existingIdx + 1);
    return;
  }
  if (!hasPartnerTurnPayload(turn) || state.existingKeys.has(aKey) || Boolean(turn.turnId && state.existingTurnIds.has(turn.turnId))) return;
  const partnerContent = sanitizeSyncedPartnerContent(turn.content || '', turn);
  const matchedIdx = findUnconsumedMatchingMessage(existingMessages, state.consumedIds, 'partner', partnerContent.trim(), cursor.partnerMsgIdx);
  if (matchedIdx >= 0) {
    cursor.partnerMsgIdx = matchedIdx + 1;
    return;
  }
  cursor.nextSeq += 1;
  input.store.appendMessage({ streamSeq: cursor.nextSeq, conversationId: input.conversationId, threadId: null, senderKind: 'partner', senderId: input.partnerId, content: partnerContent, ...(turn.turnId ? { turnId: turn.turnId } : {}), meta: buildPartnerTurnMeta(aKey, turn, input.harness, input.externalSessionId, input.agyAccountId), createdAt: turn.createdAt || new Date().toISOString() });
  state.existingKeys.add(aKey);
  if (turn.turnId) state.existingTurnIds.add(turn.turnId);
  cursor.syncedCount += 1;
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
  const state = collectExistingSyncState(existingMessages);
  const cursor: SyncTurnsCursor = { nextSeq: input.store.getLatestStreamSeq(), syncedCount: 0, userMsgIdx: 0, partnerMsgIdx: 0 };
  input.store.withTransaction(() => {
    for (let idx = 0; idx < input.turns.length; idx += 1) {
      const turn = input.turns[idx];
      syncSingleUserTurn(input.store, input.conversationId, `${input.externalSessionId}:${idx}:user`, turn, existingMessages, state, cursor);
      syncSinglePartnerTurn(input, `${input.externalSessionId}:${idx}:partner`, turn, existingMessages, state, cursor);
    }
  });
  return cursor.syncedCount;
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
    let syncedCount = 0;
    if (!this.#hasActiveTurnInConversation(sessionConv.id)) {
      const reader = trajectoryReader ?? this.#defaultReader;
      const transcript = reader.readSessionTrajectory({ harness: resolved.harness, externalSessionId: resolved.externalSessionId });
      syncedCount = syncTranscriptTurns({
        store: this.#opts.store,
        conversationId: sessionConv.id,
        partnerId: target.partnerId,
        harness: resolved.harness,
        externalSessionId: resolved.externalSessionId,
        agyAccountId: resolved.agyAccountId,
        turns: transcript.turns,
      });
    }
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

  #hasActiveTurnInConversation(conversationId: string): boolean {
    const live = this.#opts.sessionPool.listConversationSessions(conversationId);
    if (live.some((s) => s.activeTurn !== null || s.handle.getState().state === 'running')) return true;
    return typeof this.#opts.sessionPool.listActiveTurnSnapshots === 'function'
      && this.#opts.sessionPool.listActiveTurnSnapshots(conversationId).length > 0;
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
      throw httpError(404, 'SOURCE_SESSION_NOT_FOUND', dt('orchestrator.sourceSessionNotFound'));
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
