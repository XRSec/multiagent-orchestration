/**
 * Purpose: Interactive test callback and manual delivery retry executors for Task Callback management routes.
 * Context: Keeps callback-service.ts <= 320 lines while implementing POST /api/callbacks/test and /deliveries/:id/retry.
 * Exports/Usage: Export executeTestCallback and executeRetryCallbackDelivery from './callback-test-retry.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ./callback-store.ts, ./callback-dispatcher.ts.
 */
import type {
  CallbackDeliveryRecord,
  ManagedHarnessRunRecord,
  TaskCallbackRecord,
  TaskCallbackRequest,
  TestCallbackRequest,
  WorkbenchSettings,
} from '../contracts.ts';
import { CallbackDispatcher, buildTargetSummary } from './callback-dispatcher.ts';
import {
  formatConversationCallbackPayload,
  formatManagedHarnessCallbackPayload,
  formatTestCallbackPayload,
  type FormatCallbackDeps,
  type FormattedCallbackPayload,
} from './callback-formatter.ts';
import type { CallbackStore } from './callback-store.ts';
import { normalizeCallbackSettings, resolveTargetForRequest } from './callback-targets.ts';

export interface TestRetryDeps {
  readonly callbackStore: CallbackStore;
  readonly dispatcher: CallbackDispatcher;
  readonly getSettings: () => WorkbenchSettings;
  readonly listManagedHarnesses: (conversationId?: string) => ManagedHarnessRunRecord[];
  readonly formatDeps: FormatCallbackDeps;
}

export async function executeTestCallback(
  deps: TestRetryDeps,
  input: TestCallbackRequest,
): Promise<CallbackDeliveryRecord> {
  const settings = normalizeCallbackSettings(deps.getSettings().callbacks);
  const resolved = resolveTargetForRequest(
    settings,
    { channel: input.channel, chatId: input.chatId, accountIndex: input.accountIndex },
    { requireGlobalEnabled: false, requireChannelEnabled: false },
  );
  if (!resolved.ok) {
    throw Object.assign(new Error(resolved.warning), { status: 400, code: 'INVALID_CALLBACK_CHANNEL' });
  }
  const payload = formatTestCallbackPayload({ message: input.message, label: 'Test Callback' });
  const outcome = await deps.dispatcher.deliverOnce(resolved.target, payload);
  return deps.callbackStore.recordDelivery({
    callbackId: null,
    channelId: resolved.target.channelId,
    channelKind: resolved.target.kind,
    targetSummary: buildTargetSummary(resolved.target),
    label: payload.label,
    status: outcome.ok ? 'delivered' : 'failed',
    responsePreview: outcome.responsePreview,
    errorMessage: outcome.errorMessage,
    attempts: outcome.attempts,
  });
}

function buildRetryPayload(
  deps: TestRetryDeps,
  cb: TaskCallbackRecord | undefined,
  delivery: CallbackDeliveryRecord,
): FormattedCallbackPayload {
  if (cb?.targetKind === 'managed_harness' && cb.runId) {
    const run = deps.listManagedHarnesses().find((r) => r.runId === cb.runId);
    if (run) return formatManagedHarnessCallbackPayload(cb, run, deps.formatDeps);
  }
  if (cb?.targetKind === 'conversation' && cb.conversationId) {
    return formatConversationCallbackPayload(cb, deps.formatDeps);
  }
  return formatTestCallbackPayload({ callbackId: cb?.id ?? delivery.id, label: delivery.label });
}

export async function executeRetryCallbackDelivery(
  deps: TestRetryDeps,
  deliveryId: string,
): Promise<CallbackDeliveryRecord> {
  const delivery = deps.callbackStore.getDelivery(deliveryId);
  if (!delivery) {
    throw Object.assign(new Error(`Callback delivery not found: ${deliveryId}`), { status: 404, code: 'NOT_FOUND' });
  }
  const cb = delivery.callbackId ? deps.callbackStore.getCallback(delivery.callbackId) : undefined;
  const settings = normalizeCallbackSettings(deps.getSettings().callbacks);
  const request: TaskCallbackRequest = cb?.options ?? { channel: delivery.channelId };
  const resolved = resolveTargetForRequest(settings, request, { requireGlobalEnabled: false, requireChannelEnabled: false });
  if (!resolved.ok) {
    throw Object.assign(new Error(resolved.warning), { status: 400, code: 'INVALID_CALLBACK_CHANNEL' });
  }
  const payload = buildRetryPayload(deps, cb, delivery);
  const outcome = await deps.dispatcher.deliverOnce(resolved.target, payload);
  const attempts = delivery.attempts + 1;
  const nextStatus = outcome.ok ? 'delivered' : 'failed';
  if (cb) deps.callbackStore.markCallbackSettled(cb.id, nextStatus, attempts, outcome.errorMessage);
  return deps.callbackStore.updateDelivery(delivery.id, {
    status: nextStatus,
    responsePreview: outcome.responsePreview,
    errorMessage: outcome.errorMessage,
    attempts,
  });
}
