/**
 * Purpose: Wiring factory assembling DispatchJobStore, VerifyLockManager, DispatchQueueService, RuntimeMcpHost bridge, and BlackboardCoordinator provider.
 * Context: Keeps orchestrator/index.ts within the <=500 line budget while binding all Track T77 Part B subsystems.
 * Exports/Usage: Export createDispatchSubsystem and DispatchSubsystem from './dispatch-bridge-factory.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/dispatch-job-store.ts, ./dispatch-queue-service.ts.
 */
import { DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ConversationCoordinator } from './conversation-coordinator.ts';
import { DispatchQueueService } from './dispatch-queue-service.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import { VerifyLockManager } from './verify-lock.ts';

export interface CreateDispatchSubsystemDeps {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly coordinator: ConversationCoordinator;
}

export interface DispatchSubsystem {
  readonly jobStore: DispatchJobStore;
  readonly verifyLock: VerifyLockManager;
  readonly dispatchQueueService: DispatchQueueService;
}

export function createDispatchSubsystem(deps: CreateDispatchSubsystemDeps): DispatchSubsystem {
  const jobStore = new DispatchJobStore(deps.store.db);
  const verifyLock = new VerifyLockManager();
  const dispatchQueueService = new DispatchQueueService({
    store: deps.store,
    jobStore,
    verifyLock,
    sessionPool: deps.sessionPool,
    managedHarnessManager: deps.managedHarnessManager,
    emitStreamEvent: (event) => deps.coordinator.emitStreamEvent(event),
    emitQueueUpdated: (conversationId, threadId) => deps.coordinator.historyService.emitQueueUpdated(conversationId, threadId),
  });

  deps.sessionPool.setOnDispatchTurnSettled((settled) => {
    dispatchQueueService.handlePartnerTurnSettled(settled);
  });

  deps.sessionPool.runtimeMcpHost.setDispatchBridgeFactory((ctx) =>
    dispatchQueueService.createToolBridge({
      conversationId: ctx.conversationId,
      threadId: null,
      partnerId: ctx.partnerId,
      isManagedChild: ctx.isManagedChild,
    }),
  );

  const blackboard = deps.coordinator.blackboard as {
    setDispatchJobsProvider?: (provider?: (conversationId: string) => readonly DispatchJobRecord[]) => void;
  };
  blackboard.setDispatchJobsProvider?.((conversationId) => jobStore.listJobs(conversationId));

  return { jobStore, verifyLock, dispatchQueueService };
}
