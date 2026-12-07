/**
 * Purpose: Frozen contracts for Expert Mode runtime snapshot (primary session commands, 1:1 companion launch, and managed harnesses).
 * Context: Mirrors packages/web-ui/src/types/expertRuntime.ts for GET /api/conversations/:id/expert-runtime.
 * Exports/Usage: Re-exported via ./contracts.ts; implemented by ExpertRuntimeService and MbotDaemonService.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), @multiagent/agent-bridge/contracts.
 */
import type { HarnessId, HarnessLaunchCommand } from '@multiagent/agent-bridge/contracts';
import type { ConversationCompanionSnapshot } from './contracts-companion.ts';
import type { ManagedHarnessModelSource, ManagedHarnessRunStatus } from './contracts-managed-harness.ts';

export type ExpertSessionState = 'running' | 'idle' | 'detached' | 'not_started';

export interface ExpertSessionCommandItem {
  readonly scopeKey: string;
  readonly partnerId: string;
  readonly partnerName: string;
  readonly harness: HarnessId;
  readonly daemonSessionId: string | null;
  readonly externalSessionId: string | null;
  readonly state: ExpertSessionState;
  readonly resolvedModel: string | null;
  readonly contextTokens: number;
  readonly launchCommand: HarnessLaunchCommand | null;
  readonly updatedAt: string | null;
}

export interface ExpertManagedHarnessItem {
  readonly runId: string;
  readonly role: string;
  readonly title: string;
  readonly harness: HarnessId;
  readonly status: ManagedHarnessRunStatus;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly durationMs: number | null;
  readonly launchCommand: HarnessLaunchCommand | null;
  readonly startedAt: string;
}

export interface ConversationExpertRuntimeSnapshot {
  readonly conversationId: string;
  readonly capturedAt: string;
  readonly primarySessions: readonly ExpertSessionCommandItem[];
  readonly companion: ConversationCompanionSnapshot & {
    readonly launchCommand: HarnessLaunchCommand | null;
  };
  readonly managedHarnesses: readonly ExpertManagedHarnessItem[];
}

export interface DaemonExpertRuntimeFacade {
  getConversationExpertRuntime(conversationId: string): ConversationExpertRuntimeSnapshot;
}
