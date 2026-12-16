/**
 * Purpose: Frozen routine domain contracts, execution mode types, and Zod validation schemas for @multiagent/daemon-server.
 * Context: Extracted from contracts.ts to keep contract modules under 500 lines and add deterministic script routine support.
 * Exports/Usage: Re-exported via './contracts.ts' for store, scheduler, HTTP routes, and orchestrator services.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema,
  HarnessIdSchema,
  PartnerIdSchema,
  type EffortLevel,
  type HarnessId,
} from '@multiagent/agent-bridge/contracts';

export const SCHEDULE_KINDS = ['interval', 'cron'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];
export const ScheduleKindSchema = z.enum(SCHEDULE_KINDS);

export const ROUTINE_EXECUTION_MODES = ['llm', 'script'] as const;
export type RoutineExecutionMode = (typeof ROUTINE_EXECUTION_MODES)[number];
export const RoutineExecutionModeSchema = z.enum(ROUTINE_EXECUTION_MODES);

export const ROUTINE_RUN_MODES = ['bound', 'persistent', 'fresh'] as const;
export type RoutineRunMode = (typeof ROUTINE_RUN_MODES)[number];
export const RoutineRunModeSchema = z.enum(ROUTINE_RUN_MODES);

export function resolveEffectiveCreateRunMode(input: {
  runMode?: RoutineRunMode;
  conversationId?: string;
  persistentSession?: boolean;
}): RoutineRunMode {
  if (input.runMode) return input.runMode;
  const hasConv = (input.conversationId ?? '').trim().length > 0;
  if (hasConv) return 'bound';
  return input.persistentSession ? 'persistent' : 'bound';
}

export interface RoutineScriptConfig {
  readonly command: string;
  readonly timeoutMs?: number;
  readonly escalateOnNonZero?: boolean;
  readonly escalatePattern?: string;
}

export const RoutineScriptConfigSchema = z.object({
  command: z.string().trim().min(1).max(4_000),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
  escalateOnNonZero: z.boolean().optional(),
  escalatePattern: z.string().max(1_000).optional(),
});

export interface RoutineRecord {
  id: string;
  name: string;
  partnerId: string;
  harness: HarnessId;
  conversationId: string;
  threadId: string | null;
  prompt: string;
  scheduleKind: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
  enabled: boolean;
  persistentSession: boolean;
  silentWhenIdle: boolean;
  runMode?: RoutineRunMode;
  cwd?: string | null;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  autoConversationId?: string | null;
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

export const CreateRoutineInputSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().trim().min(1).max(160),
    partnerId: PartnerIdSchema,
    harness: HarnessIdSchema.optional(),
    runMode: RoutineRunModeSchema.optional(),
    conversationId: z.string().optional().default(''),
    threadId: z.string().min(1).nullable().optional(),
    cwd: z.string().trim().min(1).nullable().optional(),
    modelOverride: z.string().trim().nullable().optional(),
    effortLevel: EffortLevelSchema.nullable().optional(),
    prompt: z.string().default(''),
    executionMode: RoutineExecutionModeSchema.default('llm'),
    scriptConfig: RoutineScriptConfigSchema.optional(),
    scheduleKind: ScheduleKindSchema,
    intervalMs: z.number().int().positive().optional(),
    cronExpr: z.string().trim().min(1).optional(),
    enabled: z.boolean().default(true),
    persistentSession: z.boolean().default(false),
    silentWhenIdle: z.boolean().default(true),
  })
  .refine(
    (d) => resolveEffectiveCreateRunMode(d) !== 'bound' || d.conversationId.trim().length > 0,
    { message: 'Bound routine requires a non-empty conversationId.' },
  )
  .refine(
    (d) =>
      d.scheduleKind === 'interval'
        ? typeof d.intervalMs === 'number' && d.intervalMs > 0
        : typeof d.cronExpr === 'string' && d.cronExpr.length > 0,
    { message: 'Routine schedule requires intervalMs for interval or cronExpr for cron.' },
  )
  .refine(
    (d) =>
      d.executionMode === 'script'
        ? typeof d.scriptConfig?.command === 'string' && d.scriptConfig.command.trim().length > 0
        : d.prompt.length > 0,
    { message: 'LLM routine requires non-empty prompt; script routine requires non-empty scriptConfig.command.' },
  );

export type CreateRoutineInput = z.input<typeof CreateRoutineInputSchema>;

export const UpdateRoutineInputSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  partnerId: PartnerIdSchema.optional(),
  harness: HarnessIdSchema.optional(),
  conversationId: z.string().optional(),
  threadId: z.string().min(1).nullable().optional(),
  runMode: RoutineRunModeSchema.optional(),
  cwd: z.string().trim().min(1).nullable().optional(),
  modelOverride: z.string().trim().nullable().optional(),
  effortLevel: EffortLevelSchema.nullable().optional(),
  autoConversationId: z.string().trim().min(1).nullable().optional(),
  prompt: z.string().optional(),
  executionMode: RoutineExecutionModeSchema.optional(),
  scriptConfig: RoutineScriptConfigSchema.optional(),
  scheduleKind: ScheduleKindSchema.optional(),
  intervalMs: z.number().int().positive().optional(),
  cronExpr: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  persistentSession: z.boolean().optional(),
  silentWhenIdle: z.boolean().optional(),
  lastRunAt: z.string().min(1).optional(),
  nextRunAt: z.string().min(1).optional(),
  lastStatus: z.string().min(1).optional(),
});

export type UpdateRoutineInput = z.input<typeof UpdateRoutineInputSchema>;
