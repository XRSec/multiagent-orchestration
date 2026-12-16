/**
 * Purpose: Frozen Web UI scheduled routine contracts mirroring @multiagent/daemon-server contracts-routine.ts.
 * Context: Extracted from types/index.ts to stay well under 500 lines and support deterministic script routines.
 * Exports/Usage: Re-exported from './index.ts' for daemonClient, daemonStore, and features/routines/* views.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { EffortLevel, HarnessId } from './index.ts';

export const SCHEDULE_KINDS = ['interval', 'cron'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export const ROUTINE_EXECUTION_MODES = ['llm', 'script'] as const;
export type RoutineExecutionMode = (typeof ROUTINE_EXECUTION_MODES)[number];

export const ROUTINE_RUN_MODES = ['bound', 'persistent', 'fresh'] as const;
export type RoutineRunMode = (typeof ROUTINE_RUN_MODES)[number];

export interface RoutineScriptConfig {
  readonly command: string;
  readonly timeoutMs?: number;
  readonly escalateOnNonZero?: boolean;
  readonly escalatePattern?: string;
}

export interface RoutineRecord {
  id: string;
  name: string;
  partnerId: string;
  harness: HarnessId;
  conversationId: string;
  threadId: string | null;
  runMode?: RoutineRunMode;
  cwd?: string | null;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  autoConversationId?: string | null;
  prompt: string;
  scheduleKind: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
  enabled: boolean;
  persistentSession: boolean;
  silentWhenIdle: boolean;
  executionMode?: RoutineExecutionMode;
  scriptConfig?: RoutineScriptConfig;
  lastExitCode?: number | null;
  lastOutputTail?: string | null;
  lastRunAt?: string;
  nextRunAt?: string;
  lastStatus?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRoutineInput {
  id?: string;
  name: string;
  partnerId: string;
  harness?: HarnessId;
  conversationId?: string;
  threadId?: string | null;
  runMode?: RoutineRunMode;
  cwd?: string | null;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  prompt?: string;
  executionMode?: RoutineExecutionMode;
  scriptConfig?: RoutineScriptConfig;
  scheduleKind: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
  enabled?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
}

export interface UpdateRoutineInput {
  name?: string;
  partnerId?: string;
  harness?: HarnessId;
  conversationId?: string;
  threadId?: string | null;
  runMode?: RoutineRunMode;
  cwd?: string | null;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  prompt?: string;
  executionMode?: RoutineExecutionMode;
  scriptConfig?: RoutineScriptConfig;
  scheduleKind?: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
  enabled?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  lastStatus?: string;
}

export interface RoutineTriggerResult {
  routine: RoutineRecord;
  suppressedIdle: boolean;
}
