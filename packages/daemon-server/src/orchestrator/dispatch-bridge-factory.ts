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
import { PeerCommsService } from './peer-comms-service.ts';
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
  readonly peerCommsService: PeerCommsService;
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
    assemblePartnerPrompt: (input) => {
      const assembled = deps.coordinator.blackboard.assembleOutboundPromptWithMeta({
        conversationId: input.conversationId,
        threadId: input.threadId,
        partnerId: input.partnerId,
        harness: input.harness,
        userText: input.basePrompt,
      });
      return {
        promptText: assembled.prompt,
        ...(assembled.forceFresh ? { forceFresh: true } : {}),
      };
    },
  });

  const peerCommsService = new PeerCommsService({
    store: deps.store,
    sessionPool: deps.sessionPool,
    coordinator: deps.coordinator,
  });

  deps.sessionPool.setOnDispatchTurnSettled((settled) => {
    dispatchQueueService.handlePartnerTurnSettled(settled);
  });

  deps.coordinator.subscribeStream((envelope) => {
    if (envelope.payload.type === 'message_created' && envelope.payload.message.senderKind === 'user') {
      peerCommsService.resetDepth(envelope.payload.message.conversationId, envelope.payload.message.threadId);
    } else if (envelope.payload.type === 'conversation_deleted') {
      peerCommsService.clearConversation(envelope.payload.conversationId);
    } else if (envelope.payload.type === 'conversation_upserted' && envelope.payload.conversation.trashedAt !== null) {
      peerCommsService.clearConversation(envelope.payload.conversation.id);
    }
  });

  deps.sessionPool.runtimeMcpHost.setDispatchBridgeFactory((ctx) => {
    const callerCtx = {
      conversationId: ctx.conversationId,
      threadId: ctx.threadId ?? null,
      partnerId: ctx.partnerId,
      isManagedChild: ctx.isManagedChild,
    };
    return {
      ...dispatchQueueService.createToolBridge(callerCtx),
      peerComms: peerCommsService.createToolBridge(callerCtx),
    };
  });

  deps.managedHarnessManager.setWorkerAskLeadBridgeFactory?.((ctx) => {
    const callerCtx = {
      conversationId: ctx.conversationId,
      threadId: ctx.threadId ?? null,
      partnerId: ctx.partnerId,
      isManagedChild: true,
    };
    return {
      askLead: (input) => dispatchQueueService.askLead(callerCtx, ctx.dispatchJobId && !input.jobId ? { ...input, jobId: ctx.dispatchJobId } : input),
      replyLead: (input) => dispatchQueueService.replyLead(callerCtx, ctx.dispatchJobId && !input.jobId ? { ...input, jobId: ctx.dispatchJobId } : input),
    };
  });

  const blackboard = deps.coordinator.blackboard as {
    setDispatchJobsProvider?: (provider?: (conversationId: string) => readonly DispatchJobRecord[]) => void;
  };
  blackboard.setDispatchJobsProvider?.((conversationId) => jobStore.listJobs(conversationId));

  return { jobStore, verifyLock, dispatchQueueService, peerCommsService };
}
