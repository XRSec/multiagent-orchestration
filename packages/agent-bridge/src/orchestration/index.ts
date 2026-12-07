/**
 * Purpose: Barrel exports for @multiagent/agent-bridge Orca-style partner orchestration.
 * Context: Re-exports FIFO delegation hub, delivery target interface, and queue input contracts.
 * Exports/Usage: Re-exports PartnerOrchestrationHub, PartnerDeliveryTarget, and input types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./partner-queue.ts.
 */
export {
  PartnerOrchestrationHub,
  type InterruptPartnerInput,
  type PartnerDeliveryTarget,
  type PartnerOrchestrationHubOptions,
  type QueueMutationObserver,
  type SendPartnerMessageInput,
} from './partner-queue.ts';
