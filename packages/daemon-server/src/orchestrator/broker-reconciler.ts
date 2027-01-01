/**
 * Purpose: Connects SessionRunnerBrokerClient and reconciles live broker sessions across daemon hot restarts.
 * Context: Reattaches active child turns, restores in-flight accumulators, replays missed events, and syncs pending permissions.
 * Exports/Usage: Export connectBrokerClient, reconcileBrokerSessions, BrokerReconnectWatchdog, and createBrokerReconnectWatchdog.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/import-store.ts, and ./turn-trajectory.ts.
 */
import {
  ensureSessionRunnerBroker,
  type BrokerSessionDescriptor,
  type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type {
  DaemonStreamEnvelope,
  DaemonStreamPayload,
  PermissionTicketRecord,
} from '../contracts.ts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { backfillMissedTerminalTurn } from './broker-reconciler-backfill.ts';
import type { ChatMessageAppender } from './scope-turn-handler.ts';
import { reconcileStaleStreamTurns } from './stale-turn-reconciler.ts';
import {
  reconstructActiveTurnFromEvents,
  type ActiveTurnTracker,
} from './turn-trajectory.ts';

export interface ReconciledSessionRegistration {
  scopeKey: string;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  harness: BrokerSessionDescriptor['harness'];
  cwd: string;
  readonly agyAccountId?: string;
  handle: import('@multiagent/agent-bridge/contracts').HarnessSessionHandle;
  activeTurn: ActiveTurnTracker | null;
}

export interface ReconcileBrokerOptions {
  onDispatchTurnSettled?: (input: import('./dispatch-turn.ts').DispatchSettlement) => void;
  brokerClient: SessionRunnerBrokerClient;
  store: DaemonSqliteStore;
  importStore: DaemonImportStore;
  hasActiveScope: (scopeKey: string) => boolean;
  registerSession: (session: ReconciledSessionRegistration, lastPersistedSeq: number) => void;
  appendChatMessage?: ChatMessageAppender;
  stateDir?: string;
  emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
}

export async function connectBrokerClient(options: {
  stateDir: string;
  brokerCliPath?: string;
  brokerEnv?: Record<string, string>;
}): Promise<SessionRunnerBrokerClient> {
  return ensureSessionRunnerBroker({
    stateDir: options.stateDir,
    brokerCliPath: options.brokerCliPath,
    env: options.brokerEnv,
  });
}

function reconcilePendingPermissions(
  descriptor: BrokerSessionDescriptor,
  conversationId: string,
  threadId: string | null,
  store: DaemonSqliteStore,
  emitStreamEvent: ReconcileBrokerOptions['emitStreamEvent'],
): void {
  for (const perm of descriptor.pendingPermissions) {
    if (store.getPermissionTicket(perm.requestId)) continue;
    const ticket: PermissionTicketRecord = {
      requestId: perm.requestId,
      daemonSessionId: descriptor.daemonSessionId,
      conversationId,
      threadId,
      partnerId: descriptor.partnerId,
      toolName: perm.toolName,
      summary: perm.summary,
      options: [...perm.options],
      ...(perm.questions?.length ? { questions: [...perm.questions] } : {}),
      status: 'pending',
      createdAt: perm.timestamp,
    };
    store.upsertPermissionTicket(ticket);
    emitStreamEvent({
      conversationId,
      threadId,
      timestamp: perm.timestamp,
      payload: { type: 'permission_ticket', ticket },
    });
  }
}

function syncAttachedScopeMetadata(
  store: DaemonSqliteStore,
  scopeRecord: NonNullable<ReturnType<DaemonSqliteStore['getPartnerScopeSessionByDaemonId']>>,
  attached: Awaited<ReturnType<SessionRunnerBrokerClient['attachSession']>>,
): void {
  const launchCommand = attached.descriptor.launchCommand ?? attached.handle.launchCommand;
  if (!attached.descriptor.externalSessionId && !launchCommand) return;
  store.upsertPartnerScopeSession({
    ...scopeRecord,
    ...(attached.descriptor.externalSessionId ? { externalSessionId: attached.descriptor.externalSessionId } : {}),
    ...(launchCommand ? { launchCommand } : {}),
    updatedAt: new Date().toISOString(),
  });
}

function resolveReattachedAfterSeq(
  attached: Awaited<ReturnType<SessionRunnerBrokerClient['attachSession']>>,
  scopeRecord: NonNullable<ReturnType<DaemonSqliteStore['getPartnerScopeSessionByDaemonId']>>,
  lastPersistedSeq: number,
  options: ReconcileBrokerOptions,
): number {
  if (!options.appendChatMessage) return lastPersistedSeq;
  return backfillMissedTerminalTurn({
    onDispatchTurnSettled: options.onDispatchTurnSettled,
    descriptor: attached.descriptor,
    currentTurnEvents: attached.currentTurnEvents,
    lastPersistedSeq,
    conversationId: scopeRecord.conversationId,
    threadId: scopeRecord.threadId,
    partnerId: scopeRecord.partnerId,
    store: options.store,
    importStore: options.importStore,
    appendChatMessage: options.appendChatMessage,
    emitStreamEvent: options.emitStreamEvent,
    agyAccountId: scopeRecord.agyAccountId ?? undefined,
    stateDir: options.stateDir,
  }).nextAfterSeq;
}

async function reattachBrokerSession(
  descriptor: BrokerSessionDescriptor,
  options: ReconcileBrokerOptions,
): Promise<boolean> {
  const scopeRecord = options.store.getPartnerScopeSessionByDaemonId(descriptor.daemonSessionId);
  if (!scopeRecord || options.hasActiveScope(scopeRecord.scopeKey)) return false;

  const conversation = options.store.getConversation(scopeRecord.conversationId);
  if (!conversation) return false;

  const lastPersistedSeq = options.importStore.getLastPersistedSessionEventSeq(descriptor.daemonSessionId);
  const attached = await options.brokerClient.attachSession(descriptor.daemonSessionId, {
    afterSeq: lastPersistedSeq,
  });
  syncAttachedScopeMetadata(options.store, scopeRecord, attached);
  const nextAfterSeq = resolveReattachedAfterSeq(attached, scopeRecord, lastPersistedSeq, options);
  const activeTurn = reconstructActiveTurnFromEvents(attached.currentTurnEvents, nextAfterSeq);

  options.registerSession(
    {
      scopeKey: scopeRecord.scopeKey,
      conversationId: scopeRecord.conversationId,
      threadId: scopeRecord.threadId,
      partnerId: scopeRecord.partnerId,
      harness: attached.descriptor.harness,
      cwd: attached.descriptor.cwd || conversation.cwd,
      agyAccountId: scopeRecord.agyAccountId ?? undefined,
      handle: attached.handle,
      activeTurn,
    },
    nextAfterSeq,
  );

  reconcilePendingPermissions(
    attached.descriptor,
    scopeRecord.conversationId,
    scopeRecord.threadId,
    options.store,
    options.emitStreamEvent,
  );
  return true;
}

export async function reconcileBrokerSessions(options: ReconcileBrokerOptions): Promise<number> {
  const descriptors = await options.brokerClient.listSessions();
  const liveDaemonSessionIds = new Set<string>();
  let reattachedCount = 0;
  for (const descriptor of descriptors) {
    if (descriptor.state === 'closed') continue;
    liveDaemonSessionIds.add(descriptor.daemonSessionId);
    const ok = await reattachBrokerSession(descriptor, options);
    if (ok) reattachedCount += 1;
  }
  reconcileStaleStreamTurns({
    store: options.store,
    emitStreamEvent: options.emitStreamEvent,
    liveDaemonSessionIds,
    appendChatMessage: options.appendChatMessage,
    importStore: options.importStore,
    stateDir: options.stateDir,
  });
  return reattachedCount;
}

export interface BrokerReconnectWatchdogOptions {
  getClient: () => SessionRunnerBrokerClient | undefined;
  connect: () => Promise<SessionRunnerBrokerClient>;
  reconcile?: (client: SessionRunnerBrokerClient) => Promise<number>;
  reconcileOptions?: Omit<ReconcileBrokerOptions, 'brokerClient'>;
  onReconnected?: (client: SessionRunnerBrokerClient, reattachedCount: number) => void | Promise<void>;
  onError?: (err: unknown, attempt: number) => void;
  onExhausted?: (lastError: unknown, attempts: number) => void;
  probeIntervalMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  maxConsecutiveFailures?: number;
  connectOnMissing?: boolean;
}

export interface BrokerReconnectWatchdogState {
  running: boolean;
  consecutiveFailures: number;
  reconnectCount: number;
}

export class BrokerReconnectWatchdog {
  readonly #options: BrokerReconnectWatchdogOptions;
  readonly #probeIntervalMs: number;
  readonly #initialBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxConsecutiveFailures: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #inFlight = false;
  #consecutiveFailures = 0;
  #reconnectCount = 0;

  constructor(options: BrokerReconnectWatchdogOptions) {
    this.#options = options;
    this.#probeIntervalMs = Math.max(10, options.probeIntervalMs ?? 2_000);
    this.#initialBackoffMs = Math.max(10, options.initialBackoffMs ?? 250);
    this.#maxBackoffMs = Math.max(this.#initialBackoffMs, options.maxBackoffMs ?? 10_000);
    this.#maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 6);
  }

  getState(): BrokerReconnectWatchdogState {
    return {
      running: this.#running,
      consecutiveFailures: this.#consecutiveFailures,
      reconnectCount: this.#reconnectCount,
    };
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#scheduleNext(this.#probeIntervalMs);
  }

  stop(): void {
    this.#running = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  async checkOnce(): Promise<boolean> {
    if (this.#inFlight) return false;
    this.#inFlight = true;
    try {
      const client = this.#options.getClient();
      if (!client) {
        if (!this.#options.connectOnMissing) return false;
        return await this.#attemptReconnect(new Error('Broker client missing'));
      }
      try {
        await client.ping();
        this.#consecutiveFailures = 0;
        return true;
      } catch (err) {
        return await this.#attemptReconnect(err);
      }
    } finally {
      this.#inFlight = false;
    }
  }

  async #attemptReconnect(triggerErr: unknown): Promise<boolean> {
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures > this.#maxConsecutiveFailures) {
      this.stop();
      this.#options.onExhausted?.(triggerErr, this.#consecutiveFailures - 1);
      return false;
    }
    try {
      const nextClient = await this.#options.connect();
      await nextClient.ping();
      const reattached = await this.#runReconcile(nextClient);
      await this.#options.onReconnected?.(nextClient, reattached);
      this.#consecutiveFailures = 0;
      this.#reconnectCount += 1;
      return true;
    } catch (err) {
      this.#options.onError?.(err, this.#consecutiveFailures);
      if (this.#consecutiveFailures >= this.#maxConsecutiveFailures) {
        this.stop();
        this.#options.onExhausted?.(err, this.#consecutiveFailures);
      }
      return false;
    }
  }

  async #runReconcile(client: SessionRunnerBrokerClient): Promise<number> {
    if (this.#options.reconcile) return this.#options.reconcile(client);
    if (this.#options.reconcileOptions) {
      return reconcileBrokerSessions({ ...this.#options.reconcileOptions, brokerClient: client });
    }
    return 0;
  }

  #scheduleNext(overrideDelayMs?: number): void {
    if (!this.#running) return;
    const backoff = Math.min(
      this.#maxBackoffMs,
      this.#initialBackoffMs * 2 ** Math.max(0, this.#consecutiveFailures - 1),
    );
    const delay = overrideDelayMs ?? (this.#consecutiveFailures > 0 ? backoff : this.#probeIntervalMs);
    this.#timer = setTimeout(() => { void this.#tick(); }, delay);
    this.#timer.unref?.();
  }

  async #tick(): Promise<void> {
    if (!this.#running) return;
    await this.checkOnce();
    this.#scheduleNext();
  }
}

export function createBrokerReconnectWatchdog(options: BrokerReconnectWatchdogOptions): BrokerReconnectWatchdog {
  return new BrokerReconnectWatchdog(options);
}
