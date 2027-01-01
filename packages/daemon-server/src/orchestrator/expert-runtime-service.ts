/**
 * Purpose: Aggregates live/persisted primary session commands, 1:1 companion launch/distillate, and managed child harnesses.
 * Context: Powers DaemonServiceFacade.getConversationExpertRuntime and GET /api/conversations/:id/expert-runtime.
 * Exports/Usage: Export ExpertRuntimeService and ExpertRuntimeServiceOptions from './expert-runtime-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../blackboard/*, ../db/*.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import { CompanionSessionStore } from '../blackboard/companion-session-store.ts';
import type {
  ConversationExpertRuntimeSnapshot,
  ConversationRecord,
  DaemonExpertRuntimeFacade,
  ExpertManagedHarnessItem,
  ExpertSessionCommandItem,
  ExpertSessionState,
  ManagedHarnessRunRecord,
  PartnerScopeSessionRecord,
} from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import type { PooledScopeSession } from './scope-turn-handler.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface ExpertRuntimeServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly managedHarnessStore: ManagedHarnessStore;
  readonly companionSessionStore?: CompanionSessionStore;
}

interface ScopeTargetEntry {
  readonly scopeKey: string;
  readonly partnerId: string;
  readonly fallbackHarness: HarnessId;
}

function extractModelFromLaunchArgs(args?: readonly string[]): string | null {
  if (!args || args.length === 0) return null;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--model' && i + 1 < args.length && args[i + 1]) {
      return args[i + 1];
    }
    if (token.startsWith('--model=') && token.length > '--model='.length) {
      return token.slice('--model='.length);
    }
  }
  return null;
}

function resolveExpertSessionState(
  live: PooledScopeSession | undefined,
  persisted: PartnerScopeSessionRecord | undefined,
): ExpertSessionState {
  if (live) {
    const running = live.activeTurn !== null || live.draining || live.handle.getState().state === 'running';
    return running ? 'running' : 'idle';
  }
  return persisted ? 'detached' : 'not_started';
}

function collectScopeEntries(
  conv: ConversationRecord,
  liveSessions: readonly PooledScopeSession[],
  persistedSessions: readonly PartnerScopeSessionRecord[],
): ScopeTargetEntry[] {
  const entries: ScopeTargetEntry[] = [];
  const seen = new Set<string>();
  for (const member of conv.members) {
    const scopeKey = buildScopeKey(conv.id, null, member.partnerId);
    if (!seen.has(scopeKey)) {
      seen.add(scopeKey);
      entries.push({ scopeKey, partnerId: member.partnerId, fallbackHarness: member.harness });
    }
  }
  for (const persisted of persistedSessions) {
    if (!seen.has(persisted.scopeKey)) {
      seen.add(persisted.scopeKey);
      entries.push({ scopeKey: persisted.scopeKey, partnerId: persisted.partnerId, fallbackHarness: persisted.harness });
    }
  }
  for (const live of liveSessions) {
    if (!seen.has(live.scopeKey)) {
      seen.add(live.scopeKey);
      entries.push({ scopeKey: live.scopeKey, partnerId: live.partnerId, fallbackHarness: live.harness });
    }
  }
  return entries;
}

function mapManagedHarnessItem(run: ManagedHarnessRunRecord): ExpertManagedHarnessItem {
  return {
    runId: run.runId,
    role: run.role,
    title: run.title,
    harness: run.harness,
    status: run.status,
    resolvedModel: run.resolvedModel,
    modelSource: run.modelSource,
    durationMs: run.durationMs,
    launchCommand: run.launchCommand ?? null,
    startedAt: run.startedAt,
  };
}

export class ExpertRuntimeService implements DaemonExpertRuntimeFacade {
  readonly #store: DaemonSqliteStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #blackboard: BlackboardCoordinator;
  readonly #managedHarnessStore: ManagedHarnessStore;
  readonly #companionSessionStore: CompanionSessionStore;

  constructor(options: ExpertRuntimeServiceOptions) {
    this.#store = options.store;
    this.#sessionPool = options.sessionPool;
    this.#blackboard = options.blackboard;
    this.#managedHarnessStore = options.managedHarnessStore;
    this.#companionSessionStore = options.companionSessionStore ?? new CompanionSessionStore(options.store.db);
  }

  getConversationExpertRuntime(conversationId: string): ConversationExpertRuntimeSnapshot {
    const conv = this.#store.getConversation(conversationId);
    if (!conv) {
      throw Object.assign(new Error(`Conversation not found: ${conversationId}`), {
        status: 404,
        code: 'CONVERSATION_NOT_FOUND',
      });
    }
    const liveSessions = this.#sessionPool.listConversationSessions(conversationId);
    const persistedSessions = this.#store.listPartnerScopeSessions(conversationId);
    const liveByScope = new Map(liveSessions.map((s) => [s.scopeKey, s]));
    const persistedByScope = new Map(persistedSessions.map((s) => [s.scopeKey, s]));
    const entries = collectScopeEntries(conv, liveSessions, persistedSessions);
    const primarySessions = entries.map((entry) =>
      this.#buildPrimarySessionItem(conv, entry, liveByScope.get(entry.scopeKey), persistedByScope.get(entry.scopeKey)),
    );
    const companionSnapshot = this.#blackboard.getConversationCompanionSnapshot(conversationId);
    const companionRecord = this.#companionSessionStore.get(conversationId);
    const managedHarnesses = this.#managedHarnessStore.listRunsSlim(conversationId, { limit: 100 }).map(mapManagedHarnessItem);

    return {
      conversationId,
      capturedAt: new Date().toISOString(),
      primarySessions,
      companion: {
        ...companionSnapshot,
        launchCommand: companionRecord?.launchCommand ?? null,
      },
      managedHarnesses,
    };
  }

  #buildPrimarySessionItem(
    conv: ConversationRecord,
    entry: ScopeTargetEntry,
    live: PooledScopeSession | undefined,
    persisted: PartnerScopeSessionRecord | undefined,
  ): ExpertSessionCommandItem {
    const partner = this.#store.getPartner(entry.partnerId);
    const state = resolveExpertSessionState(live, persisted);
    const launchCommand = live?.handle.launchCommand ?? persisted?.launchCommand ?? null;
    const activeEpoch = this.#blackboard.epochStore.getActiveEpoch(conv.id, entry.partnerId);
    const cursor = this.#sessionPool.blackboardStore.getCursor(conv.id, entry.partnerId);
    const contextTokens = Math.max(activeEpoch?.contextTokens ?? 0, cursor?.estimatedTokens ?? 0);
    const resolvedModel =
      live?.modelOverride ??
      extractModelFromLaunchArgs(launchCommand?.args) ??
      conv.runtimeConfig?.modelOverride ??
      conv.modelOverride ??
      partner?.defaultModel ??
      null;

    return {
      scopeKey: entry.scopeKey,
      partnerId: entry.partnerId,
      partnerName: partner?.name ?? entry.partnerId,
      harness: live?.harness ?? persisted?.harness ?? entry.fallbackHarness,
      daemonSessionId: live?.handle.sessionId ?? persisted?.daemonSessionId ?? null,
      externalSessionId: live?.handle.externalSessionId ?? persisted?.externalSessionId ?? null,
      state,
      resolvedModel,
      contextTokens,
      launchCommand,
      updatedAt: persisted?.updatedAt ?? (live ? live.handle.getState().updatedAt : null),
    };
  }
}
