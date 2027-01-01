/**
 * Purpose: Frozen TypeScript contracts for Broker-managed child harness runs and REST/SSE payloads.
 * Context: Mirrors @multiagent/daemon-server ManagedHarnessRunRecord and /api/managed-harnesses/* routes.
 * Exports/Usage: Re-exported from src/types/index.ts for managedHarnessesClient, managedHarnessState, and UI views.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { EffortLevel, PermissionMode } from './engines.ts';
import type { HarnessId, NormalizedToolCall, TurnTrajectorySegment } from './index.ts';

export type SessionPermissionMode = PermissionMode;

export type ManagedHarnessModelSource =
  | 'explicit'
  | 'partner-passive'
  | 'workbench-default'
  | 'provider-slot'
  | 'harness-default';

export type ManagedHarnessRunStatus = 'running' | 'completed' | 'failed' | 'aborted';

export interface ManagedHarnessRunRecord {
  runId: string;
  parentConversationId: string;
  parentThreadId: string | null;
  parentPartnerId: string;
  daemonSessionId: string;
  externalSessionId: string | null;
  harness: HarnessId;
  role: string;
  title: string;
  cwd: string;
  requestedModel?: string | null;
  resolvedModel: string;
  modelSource: ManagedHarnessModelSource;
  effortLevel: EffortLevel;
  permissionMode: SessionPermissionMode;
  status: ManagedHarnessRunStatus;
  brokerManaged: true;
  prompt: string;
  thinkingBuffer: string;
  textBuffer: string;
  toolCalls: NormalizedToolCall[];
  segments?: TurnTrajectorySegment[];
  finalOutput: string | null;
  errorMessage: string | null;
  contextTokens: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  detailsOmitted?: boolean;
  toolCallCount?: number;
  latestToolName?: string | null;
  latestToolSummary?: string | null;
}

export interface ManagedHarnessesListResponse {
  runs: ManagedHarnessRunRecord[];
}

export interface ManagedHarnessRunResponse {
  run: ManagedHarnessRunRecord;
}

export interface ManagedHarnessSteerResponse {
  runId: string;
  ok: boolean;
  outcome: 'injected' | 'fallback_queued' | 'not_running';
  reason?: string;
}

export interface ManagedHarnessContinueResponse {
  outcome: 'steered' | 'continued';
  runId: string;
  run?: ManagedHarnessRunRecord;
  steerResult?: ManagedHarnessSteerResponse;
}
