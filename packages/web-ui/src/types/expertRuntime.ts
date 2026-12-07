/**
 * Purpose: Frozen TypeScript contracts for Expert Mode launch command inspection and 1:1 companion runtime snapshot.
 * Context: Mirrors @multiagent/agent-bridge HarnessLaunchCommand and @multiagent/daemon-server GET /api/conversations/:id/expert-runtime.
 * Exports/Usage: Re-exported from src/types/index.ts for expertRuntimeClient and RightSidebarExpertTab.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { ConversationCompanionSnapshot, HarnessId } from './index.ts';
import type { ManagedHarnessModelSource, ManagedHarnessRunStatus } from './managedHarness.ts';

export interface HarnessLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly displayCommand: string;
  readonly cwd: string;
  readonly pid?: number;
  readonly envKeys?: readonly string[];
  readonly capturedAt: string;
}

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
