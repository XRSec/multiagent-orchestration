/**
 * Purpose: Barrel exports and wiring factory for Track T109 task callback & Castor subsystem.
 * Context: Keeps orchestrator/index.ts <= 500 lines by encapsulating CallbackStore, CallbackDispatcher, CallbackService, and stream wiring.
 * Exports/Usage: Export createCallbackSubsystem, CallbackService, CallbackDispatcher, CallbackStore, and formatter/target helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../db/sqlite-store.ts, ../orchestrator/*.
 */
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ConversationCoordinator } from '../orchestrator/conversation-coordinator.ts';
import type { DispatchQueueService } from '../orchestrator/dispatch-queue-service.ts';
import type { ManagedHarnessManager } from '../orchestrator/managed-harness-manager.ts';
import type { WorkflowBlackboardService } from '../orchestrator/workflow-blackboard-service.ts';
import type { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { CallbackDispatcher } from './callback-dispatcher.ts';
import { CallbackService } from './callback-service.ts';
import { CallbackStore } from './callback-store.ts';
import { ConversationNotificationOutbound } from './conversation-notification-outbound.ts';

export { CallbackDispatcher, DEFAULT_CALLBACK_RETRY_DELAYS_MS, buildTargetSummary, substituteTemplateArgs, type CallbackDispatcherOptions, type DeliveryAttemptOutcome, type ResolvedCallbackTarget } from './callback-dispatcher.ts';
export { CallbackTransportError, extractMcpTextPreview, invokeHttpMcp, invokeStdioMcp, parseMcpResponseBody, type HttpMcpCallInput, type JsonRpcResponse, type StdioMcpCallInput } from './callback-mcp-client.ts';
export { formatConversationCallbackPayload, formatManagedHarnessCallbackPayload, formatTestCallbackPayload, type FormatCallbackDeps, type FormattedCallbackPayload } from './callback-formatter.ts';
export { CallbackService, type CallbackServiceOptions, type ConversationSettledInfo, type ConversationSettledListener } from './callback-service.ts';
export { CallbackStore, type CreateTaskCallbackInput, type RecordCallbackDeliveryInput } from './callback-store.ts';
export { buildRegistrationStatus, hasAntiLoopMarker, normalizeCallbackSettings, resolveTargetForRequest, shouldAutoFallback, type TargetResolution } from './callback-targets.ts';
export { computeFeishuWebhookSign, buildFeishuWebhookBody, parseFeishuWebhookResponse, sendFeishuWebhook, type BuildFeishuWebhookBodyInput, type FeishuCardTemplate, type SendFeishuWebhookInput } from './feishu-webhook.ts';
export { ConversationNotificationOutbound, type ConversationNotificationOutboundOptions } from './conversation-notification-outbound.ts';

export interface CreateCallbackSubsystemDeps {
  readonly store: DaemonSqliteStore;
  readonly settingsStore: WorkbenchSettingsStore;
  readonly coordinator: ConversationCoordinator;
  readonly dispatchQueueService: DispatchQueueService;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly workflowBlackboard?: WorkflowBlackboardService;
  readonly retryDelaysMs?: readonly number[];
  readonly settleDebounceMs?: number;
}

export function createCallbackSubsystem(deps: CreateCallbackSubsystemDeps): CallbackService {
  const callbackStore = new CallbackStore(deps.store.db);
  const dispatcher = new CallbackDispatcher({
    retryDelaysMs: deps.retryDelaysMs,
    getPublicBaseUrl: () => deps.settingsStore.getSettings().remoteAccess?.publicBaseUrl,
  });
  const service = new CallbackService({
    store: deps.store,
    callbackStore,
    dispatcher,
    getSettings: () => deps.settingsStore.getSettings(),
    listActiveTurns: (convId) => deps.coordinator.listActiveTurns(convId),
    listConversationQueue: (convId, threadId) => deps.coordinator.historyService.listConversationQueue(convId, threadId),
    listGroupWakes: (convId, threadId) => deps.coordinator.groupWakeService.listGroupWakes(convId, threadId),
    getDispatchSnapshot: (convId) => deps.dispatchQueueService.getSnapshot(convId),
    hasPendingDispatchWake: (convId) => deps.dispatchQueueService.hasPendingWake(convId),
    listManagedHarnesses: (convId) => deps.managedHarnessManager.listManagedHarnesses(convId),
    getConversationAffairs: deps.workflowBlackboard
      ? (convId) => deps.workflowBlackboard!.getConversationAffairs(convId)
      : undefined,
    settleDebounceMs: deps.settleDebounceMs,
  });
  const outbound = new ConversationNotificationOutbound({
    store: deps.store,
    callbackStore,
    dispatcher,
    getSettings: () => deps.settingsStore.getSettings(),
    formatDeps: service.formatDeps(),
  });
  const unsubSettled = service.onConversationSettled((convId, threadId, info) => {
    outbound.onConversationSettled(convId, threadId, info);
  });
  service.attachStreamUnsubscribe(
    deps.coordinator.subscribeStream((env) => {
      service.handleStreamEnvelope(env);
      outbound.handleStreamEnvelope(env);
    }),
  );
  service.addCloseHook(() => {
    unsubSettled();
    return outbound.close();
  });
  deps.dispatchQueueService.setOnWakeSettled((convId) => service.onDispatchWakeSettled(convId));
  return service;
}
