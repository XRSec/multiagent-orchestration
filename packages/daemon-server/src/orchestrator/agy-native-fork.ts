/**
 * Purpose: Native Antigravity ACP session/fork integration for Conversation Fork and Rewind with graceful <epoch_handoff> fallback.
 * Context: Reuses live or persisted AGY external sessions (latest or turn-level via acpMessageId) and binds forked sessions cleanly.
 * Exports/Usage: Export tryNativeAgyForkForConversation, tryNativeAgyRewindFork, and native epoch/cursor hydration helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, ../db/sqlite-store.ts, and ./session-pool.ts.
 */
import { randomUUID } from 'node:crypto';
import type { EpochStore, GroupBlackboardStore } from '../blackboard/index.ts';
import type { ChatMessageRecord, ConversationRecord, PartnerScopeSessionRecord } from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { PooledScopeSession } from './scope-turn-handler.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export type ConversationForkStrategy = 'native-turn' | 'native-latest' | 'epoch-handoff';

export type NativeAgyForkResult =
  | {
      readonly usedNativeFork: true;
      readonly forkStrategy: 'native-turn' | 'native-latest';
      readonly externalSessionId: string;
      readonly agyAccountId: string | null;
    }
  | { readonly usedNativeFork: false; readonly forkStrategy: 'epoch-handoff' };

export type NativeAgyRewindForkResult =
  | { readonly usedNativeFork: true; readonly externalSessionId: string; readonly agyAccountId: string | null }
  | { readonly usedNativeFork: false };

function readMessageAcpId(msg: ChatMessageRecord | undefined): string | undefined {
  const raw = msg?.meta?.acpMessageId;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

function resolveForkAtMessageId(
  scopeMessages: readonly ChatMessageRecord[],
  targetMessage: ChatMessageRecord,
): { isLatestMessage: boolean; forkAtMessageId?: string; missingAnchor: boolean } {
  const isLatestMessage = !scopeMessages.some((m) => m.rowId > targetMessage.rowId);
  if (isLatestMessage) return { isLatestMessage: true, missingAnchor: false };
  const direct = readMessageAcpId(targetMessage);
  if (direct) return { isLatestMessage: false, forkAtMessageId: direct, missingAnchor: false };
  for (let i = scopeMessages.length - 1; i >= 0; i -= 1) {
    const candidate = scopeMessages[i];
    if (candidate.rowId <= targetMessage.rowId && candidate.senderKind === 'partner') {
      const acpId = readMessageAcpId(candidate);
      if (acpId) return { isLatestMessage: false, forkAtMessageId: acpId, missingAnchor: false };
    }
  }
  return { isLatestMessage: false, missingAnchor: true };
}

function resolveRewindAnchorAcpId(
  scopeMessages: readonly ChatMessageRecord[],
  cutoffRowId: number,
): string | undefined {
  for (let i = scopeMessages.length - 1; i >= 0; i -= 1) {
    const candidate = scopeMessages[i];
    if (candidate.rowId > cutoffRowId) continue;
    if (candidate.rowId === cutoffRowId || candidate.senderKind === 'partner') {
      const acpId = readMessageAcpId(candidate);
      if (acpId) return acpId;
    }
  }
  return undefined;
}

function canUseLiveHandleFork(pooled: PooledScopeSession, forkAtMessageId?: string): boolean {
  if (typeof pooled.handle.forkExternalSession !== 'function') return false;
  const caps = pooled.handle.forkCapabilities;
  if (caps?.supportsNativeFork === false) return false;
  if (forkAtMessageId && caps?.supportsTurnLevelFork === false) return false;
  return true;
}

function bindForkedScopeSession(input: {
  store: DaemonSqliteStore;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  externalSessionId: string;
  agyAccountId: string | null;
  runtimeEpochSha256: string;
}): void {
  input.store.upsertPartnerScopeSession({
    scopeKey: buildScopeKey(input.conversationId, input.threadId, input.partnerId),
    conversationId: input.conversationId,
    threadId: input.threadId,
    partnerId: input.partnerId,
    harness: 'agy',
    daemonSessionId: `fork_${randomUUID()}`,
    externalSessionId: input.externalSessionId,
    agyAccountId: input.agyAccountId,
    runtimeEpochSha256: input.runtimeEpochSha256,
    updatedAt: new Date().toISOString(),
  });
}

interface NativeAgyForkInput {
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
  livePooled: PooledScopeSession | undefined;
  persisted: PartnerScopeSessionRecord | undefined;
  sourceExternalSessionId: string;
  cwd: string;
  partnerId: string;
  targetConversationId: string;
  targetThreadId: string | null;
  forkAtMessageId?: string;
  closeLiveSourceOnSuccess: boolean;
}

async function executeLiveHandleAgyFork(
  input: NativeAgyForkInput,
  livePooled: PooledScopeSession,
): Promise<{ externalSessionId: string; agyAccountId: string | null } | undefined> {
  if (!canUseLiveHandleFork(livePooled, input.forkAtMessageId)) return undefined;
  const forkRes = await livePooled.handle.forkExternalSession!({
    sourceExternalSessionId: input.sourceExternalSessionId,
    cwd: input.cwd,
    ...(input.forkAtMessageId ? { forkAtMessageId: input.forkAtMessageId } : {}),
  });
  const agyAccountId = livePooled.agyAccountId ?? input.persisted?.agyAccountId ?? null;
  if (input.closeLiveSourceOnSuccess) {
    await input.sessionPool.closeScopeSession(livePooled.scopeKey);
  }
  bindForkedScopeSession({
    store: input.store,
    conversationId: input.targetConversationId,
    threadId: input.targetThreadId,
    partnerId: input.partnerId,
    externalSessionId: forkRes.externalSessionId,
    agyAccountId,
    runtimeEpochSha256: livePooled.handle.snapshot.runtimeEpochSha256 ?? input.persisted?.runtimeEpochSha256 ?? '',
  });
  return { externalSessionId: forkRes.externalSessionId, agyAccountId };
}

function supportsRequestedFork(caps: { supportsNativeFork?: boolean; supportsTurnLevelFork?: boolean } | undefined, anchor?: string) {
  return caps?.supportsNativeFork !== false && !(anchor && caps?.supportsTurnLevelFork === false);
}

function isSingleAgy(conv: ConversationRecord) {
  return conv.members.length === 1 && conv.members[0].harness === 'agy';
}

async function executePersistedAgyFork(
  input: NativeAgyForkInput,
  persisted: PartnerScopeSessionRecord,
): Promise<{ externalSessionId: string; agyAccountId: string | null } | undefined> {
  const forkedPooled = await input.sessionPool.ensureScopeSession({
    conversationId: input.targetConversationId,
    threadId: input.targetThreadId,
    partnerId: input.partnerId,
    harness: 'agy',
    cwd: input.cwd,
    preferredAgyAccountId: persisted.agyAccountId ?? undefined,
    launchOverride: {
      resumeExternalSessionId: input.sourceExternalSessionId,
      forkSession: true,
      ...(input.forkAtMessageId ? { forkAtMessageId: input.forkAtMessageId } : {}),
    },
  });
  const caps = forkedPooled.handle.forkCapabilities;
  const unsupported = !supportsRequestedFork(caps, input.forkAtMessageId) || !forkedPooled.handle.externalSessionId;
  if (unsupported) {
    await input.sessionPool.closeScopeSession(forkedPooled.scopeKey).catch(() => {});
    input.sessionPool.clearScopeExternalSessionBinding(input.targetConversationId, input.partnerId, 'agy', input.targetThreadId);
    return undefined;
  }
  return {
    externalSessionId: forkedPooled.handle.externalSessionId!,
    agyAccountId: forkedPooled.agyAccountId ?? persisted.agyAccountId ?? null,
  };
}

async function executeNativeAgyFork(
  input: NativeAgyForkInput,
): Promise<{ externalSessionId: string; agyAccountId: string | null } | undefined> {
  if (input.livePooled) return executeLiveHandleAgyFork(input, input.livePooled);
  if (!input.persisted?.externalSessionId) return undefined;
  return executePersistedAgyFork(input, input.persisted);
}

export async function tryNativeAgyForkForConversation(input: {
  source: ConversationRecord;
  targetMessage: ChatMessageRecord;
  scopeMessages: readonly ChatMessageRecord[];
  newConversationId: string;
  threadId: string | null;
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
}): Promise<NativeAgyForkResult> {
  if (!isSingleAgy(input.source)) {
    return { usedNativeFork: false, forkStrategy: 'epoch-handoff' };
  }
  const partnerId = input.source.members[0].partnerId;
  const anchor = resolveForkAtMessageId(input.scopeMessages, input.targetMessage);
  if (anchor.missingAnchor) {
    return { usedNativeFork: false, forkStrategy: 'epoch-handoff' };
  }
  const livePooled = input.sessionPool
    .listConversationSessions(input.source.id)
    .find((s) => s.threadId === input.threadId && s.partnerId === partnerId);
  const persisted = input.store.getPartnerScopeSession(input.source.id, input.threadId, partnerId);
  const sourceExternalSessionId = livePooled?.handle.externalSessionId ?? persisted?.externalSessionId;
  if (!sourceExternalSessionId) {
    return { usedNativeFork: false, forkStrategy: 'epoch-handoff' };
  }
  try {
    const res = await executeNativeAgyFork({
      store: input.store,
      sessionPool: input.sessionPool,
      livePooled,
      persisted,
      sourceExternalSessionId,
      cwd: input.source.cwd,
      partnerId,
      targetConversationId: input.newConversationId,
      targetThreadId: null,
      forkAtMessageId: anchor.forkAtMessageId,
      closeLiveSourceOnSuccess: false,
    });
    if (!res) return { usedNativeFork: false, forkStrategy: 'epoch-handoff' };
    return {
      usedNativeFork: true,
      forkStrategy: anchor.forkAtMessageId ? 'native-turn' : 'native-latest',
      externalSessionId: res.externalSessionId,
      agyAccountId: res.agyAccountId,
    };
  } catch {
    return { usedNativeFork: false, forkStrategy: 'epoch-handoff' };
  }
}

export async function tryNativeAgyRewindFork(input: {
  conversation: ConversationRecord;
  targetMessage: ChatMessageRecord;
  includeTarget: boolean;
  scopeMessages: readonly ChatMessageRecord[];
  threadId: string | null;
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
}): Promise<NativeAgyRewindForkResult> {
  if (!isSingleAgy(input.conversation)) {
    return { usedNativeFork: false };
  }
  const partnerId = input.conversation.members[0].partnerId;
  const cutoffRowId = input.includeTarget ? input.targetMessage.rowId - 1 : input.targetMessage.rowId;
  const forkAtMessageId = resolveRewindAnchorAcpId(input.scopeMessages, cutoffRowId);
  if (!forkAtMessageId) return { usedNativeFork: false };
  const livePooled = input.sessionPool
    .listConversationSessions(input.conversation.id)
    .find((s) => s.threadId === input.threadId && s.partnerId === partnerId);
  const persisted = input.store.getPartnerScopeSession(input.conversation.id, input.threadId, partnerId);
  const sourceExternalSessionId = livePooled?.handle.externalSessionId ?? persisted?.externalSessionId;
  if (!sourceExternalSessionId) return { usedNativeFork: false };
  try {
    const res = await executeNativeAgyFork({
      store: input.store,
      sessionPool: input.sessionPool,
      livePooled,
      persisted,
      sourceExternalSessionId,
      cwd: input.conversation.cwd,
      partnerId,
      targetConversationId: input.conversation.id,
      targetThreadId: input.threadId,
      forkAtMessageId,
      closeLiveSourceOnSuccess: true,
    });
    if (!res) return { usedNativeFork: false };
    return { usedNativeFork: true, externalSessionId: res.externalSessionId, agyAccountId: res.agyAccountId };
  } catch {
    return { usedNativeFork: false };
  }
}

export function hydrateNativeForkEpochAndCursor(input: {
  blackboard: GroupBlackboardStore;
  epochStore: EpochStore;
  conversationId: string;
  partnerId: string;
  externalSessionId: string;
  latestEntrySeq: number;
  harness?: 'agy' | 'claude-code';
}): void {
  const harness = input.harness ?? 'agy';
  const epoch = input.epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, input.latestEntrySeq, harness);
  input.epochStore.updateEpochTokens(epoch.id, 0, input.externalSessionId, { reset: true }, harness);
  const groupEpoch = input.blackboard.getGroupLeaseEpoch(input.conversationId);
  input.blackboard.upsertCursor({
    conversationId: input.conversationId,
    partnerId: input.partnerId,
    lastSeenEntrySeq: input.latestEntrySeq,
    leaseEpoch: groupEpoch,
    lastTurnAtMs: Date.now(),
    estimatedTokens: 0,
  });
}

export function hydrateNativeRewindEpochAndCursor(input: {
  blackboard: GroupBlackboardStore;
  epochStore: EpochStore;
  conversationId: string; threadId?: string | null;
  partnerId: string;
  externalSessionId: string;
}): void {
  const latestSeq = input.blackboard.listEntries(input.conversationId, { threadId: input.threadId, limit: 1, order: 'desc' })[0]?.entrySeq ?? 0;
  const epoch = input.epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, latestSeq, 'agy', input.threadId);
  input.epochStore.updateEpochTokens(epoch.id, 0, input.externalSessionId, { reset: true }, 'agy');
  const groupEpoch = input.blackboard.getGroupLeaseEpoch(input.conversationId, input.threadId);
  input.blackboard.upsertCursor({
    conversationId: input.conversationId, threadId: input.threadId,
    partnerId: input.partnerId,
    lastSeenEntrySeq: latestSeq,
    leaseEpoch: groupEpoch,
    lastTurnAtMs: Date.now(),
    estimatedTokens: 0,
  });
}
