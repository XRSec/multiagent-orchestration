/**
 * Purpose: Pure global defaultStartupModel inheritance, Smart Route availability assertion, and post-message harness routing helpers.
 * Context: Keeps conversation-coordinator.ts, conversation-runtime-helpers.ts, and scope-session-lifecycle.ts <= 500 lines for Track T82.
 * Exports/Usage: Export SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE, SmartRouteNoAvailableSourceError, resolveEffectiveRoutingModel, resolveStartupSmartRouteHarness, assertSmartRouteHasAvailableSource, and resolvePostMessageTargetHarness.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, ../engines/*.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  CatalogModelEntry,
  ConversationRecord,
  RegisteredPartnerRecord,
  SmartRouteRecord,
} from '../contracts.ts';
import {
  resolveAvailableHarnessOrThrow,
  type ClaudeAvailabilityCheckable,
} from '../engines/claude-availability-guard.ts';
import { resolveHarnessForModel } from '../engines/model-harness-router.ts';
import {
  extractSmartRouteId,
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from '../engines/smart-route-resolver.ts';
import { dt } from '../i18n/index.ts';

export const SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE = 'SMART_ROUTE_NO_AVAILABLE_SOURCE';

export class SmartRouteNoAvailableSourceError extends Error {
  readonly statusCode = 409;
  readonly status = 409;
  readonly code = SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE;
  readonly routeId: string;

  constructor(routeId: string, routeName?: string) {
    const label = routeName?.trim()
      ? dt('smartRoute.routeLabelWithName', { name: routeName.trim(), routeId })
      : routeId;
    super(dt('smartRoute.noAvailableSource', { label }));
    this.name = 'SmartRouteNoAvailableSourceError';
    this.routeId = routeId;
  }
}

export interface EffectiveRoutingModelInput {
  readonly convModelOverride?: string | null;
  readonly launchModelOverride?: string | null;
  readonly partnerDefaultModel?: string | null;
  readonly defaultStartupModel?: string | null;
}

export function resolveEffectiveRoutingModel(input: EffectiveRoutingModelInput): string | undefined {
  return (
    input.convModelOverride?.trim() ||
    input.launchModelOverride?.trim() ||
    input.partnerDefaultModel?.trim() ||
    input.defaultStartupModel?.trim() ||
    undefined
  );
}

export function assertSmartRouteHasAvailableSource(input: {
  readonly modelId?: string | null;
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): void {
  const trimmed = input.modelId?.trim();
  if (!trimmed || !isSmartRouteModelId(trimmed)) return;
  const routeId = extractSmartRouteId(trimmed);
  if (!routeId) return;
  const routes = input.smartRoutes ?? [];
  const route = routes.find((r) => r.id === routeId);
  if (!route) return;
  const target = resolveSmartRouteTarget(trimmed, routes, undefined, input.isSourceAvailable, input.getSourceMetrics);
  if (!target) {
    throw new SmartRouteNoAvailableSourceError(route.id, route.name);
  }
}

export interface StartupSmartRouteHarnessInput {
  readonly requestedModel?: string | null;
  readonly explicitHarness?: HarnessId;
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly fallbackHarness: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
  readonly defaultStartupModel?: string | null;
}

export function resolveStartupSmartRouteHarness(input: StartupSmartRouteHarnessInput): HarnessId {
  const effectiveModel = input.requestedModel?.trim() || input.defaultStartupModel?.trim() || undefined;
  if (!effectiveModel) return input.explicitHarness ?? input.fallbackHarness;
  return resolveHarnessForModel(
    effectiveModel,
    input.explicitHarness,
    input.catalogModels,
    input.fallbackHarness,
    input.smartRoutes,
    input.isSourceAvailable,
    input.getSourceMetrics,
  );
}

export interface PostMessageTargetHarnessInput {
  readonly conversation: ConversationRecord;
  readonly threadId: string | null;
  readonly leadPartner?: RegisteredPartnerRecord;
  readonly defaultStartupModel?: string | null;
  readonly fallbackHarness: HarnessId;
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
  readonly engineService?: ClaudeAvailabilityCheckable;
  readonly enforceClaudeAvailability?: boolean;
  readonly getActiveRouteHarness: (
    conversationId: string,
    threadId: string | null,
    partnerId: string,
    modelId?: string,
  ) => HarnessId | undefined;
  readonly hasMismatchedSessionHarness: (conversationId: string, targetHarness: HarnessId) => boolean;
}

function computeHarnessMismatch(
  input: Pick<PostMessageTargetHarnessInput, 'conversation' | 'hasMismatchedSessionHarness'>,
  targetHarness: HarnessId,
): boolean {
  return (
    input.conversation.runtimeConfig?.harness !== targetHarness ||
    input.conversation.members.some((m) => m.harness !== targetHarness) ||
    input.hasMismatchedSessionHarness(input.conversation.id, targetHarness)
  );
}

function resolveNoModelTargetHarness(
  input: PostMessageTargetHarnessInput,
  fallback: HarnessId,
): { readonly targetHarness: HarnessId; readonly mismatch: boolean } | null {
  if (input.enforceClaudeAvailability === false || !input.engineService || fallback !== 'claude-code') {
    return null;
  }
  const targetHarness = resolveAvailableHarnessOrThrow({
    requestedHarness: fallback,
    catalogModels: input.catalogModels,
    engineService: input.engineService,
    fallbackHarness: input.fallbackHarness,
  });
  return { targetHarness, mismatch: computeHarnessMismatch(input, targetHarness) };
}

export function resolvePostMessageTargetHarness(
  input: PostMessageTargetHarnessInput,
): { readonly targetHarness: HarnessId; readonly mismatch: boolean } | null {
  const effectiveModel = resolveEffectiveRoutingModel({
    convModelOverride: input.conversation.runtimeConfig?.modelOverride,
    partnerDefaultModel: input.leadPartner?.defaultModel,
    defaultStartupModel: input.defaultStartupModel,
  });
  const fallback =
    input.conversation.runtimeConfig?.harness ??
    input.conversation.members[0]?.harness ??
    input.fallbackHarness;
  if (!effectiveModel) {
    return resolveNoModelTargetHarness(input, fallback);
  }
  const leadId = input.conversation.members[0]?.partnerId;
  if (leadId && input.getActiveRouteHarness(input.conversation.id, input.threadId, leadId, effectiveModel)) {
    return null;
  }
  assertSmartRouteHasAvailableSource({
    modelId: effectiveModel,
    smartRoutes: input.smartRoutes,
    isSourceAvailable: input.isSourceAvailable,
    getSourceMetrics: input.getSourceMetrics,
  });
  const resolved = resolveHarnessForModel(
    effectiveModel,
    input.conversation.runtimeConfig?.harness,
    input.catalogModels,
    fallback,
    input.smartRoutes,
    input.isSourceAvailable,
    input.getSourceMetrics,
  );
  const targetHarness =
    input.enforceClaudeAvailability !== false && input.engineService
      ? resolveAvailableHarnessOrThrow({
          requestedHarness: resolved,
          routingModel: effectiveModel,
          catalogModels: input.catalogModels,
          engineService: input.engineService,
          fallbackHarness: input.fallbackHarness,
        })
      : resolved;
  return { targetHarness, mismatch: computeHarnessMismatch(input, targetHarness) };
}
