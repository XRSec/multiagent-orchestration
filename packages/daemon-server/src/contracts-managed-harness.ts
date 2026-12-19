/**
 * Purpose: Frozen Track T7 wire contracts, Zod schemas, and facade types for Broker-managed child harnesses.
 * Context: Re-exported by ./contracts.ts for ManagedHarnessStore, ManagedHarnessManager, HTTP routes, and Web UI.
 * Exports/Usage: Import schemas and types via '@multiagent/daemon-server/contracts' or './contracts-managed-harness.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema,
  HarnessIdSchema,
  ImageAttachmentSchema,
  NormalizedToolCallSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type HarnessId,
  type HarnessLaunchCommand,
  type ImageAttachment,
  type NormalizedToolCall,
  type SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';
import { TaskCallbackRequestSchema, type TaskCallbackRequest } from './contracts-callbacks.ts';

export const NormalizedPermissionModeSchema = SessionPermissionModeSchema.optional();
export const RequiredNormalizedPermissionModeSchema = SessionPermissionModeSchema;


export const HarnessLaunchCommandSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  displayCommand: z.string(),
  cwd: z.string(),
  pid: z.number().int().optional(),
  envKeys: z.array(z.string()).optional(),
  capturedAt: z.string(),
});

export const MANAGED_HARNESS_MODEL_SOURCES = [
  'explicit',
  'partner-passive',
  'workbench-default',
  'provider-slot',
  'harness-default',
] as const;
export type ManagedHarnessModelSource = (typeof MANAGED_HARNESS_MODEL_SOURCES)[number];
export const ManagedHarnessModelSourceSchema = z.enum(MANAGED_HARNESS_MODEL_SOURCES);

export const MANAGED_HARNESS_MODEL_RESOLUTION_KINDS = ['direct', 'routed'] as const;
export type ManagedHarnessModelResolutionKind = (typeof MANAGED_HARNESS_MODEL_RESOLUTION_KINDS)[number];
export const ManagedHarnessModelResolutionKindSchema = z.enum(MANAGED_HARNESS_MODEL_RESOLUTION_KINDS);

export const MANAGED_HARNESS_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'aborted',
] as const;
export type ManagedHarnessRunStatus = (typeof MANAGED_HARNESS_RUN_STATUSES)[number];
export const ManagedHarnessRunStatusSchema = z.enum(MANAGED_HARNESS_RUN_STATUSES);

export const ManagedHarnessRunRecordSchema = z.object({
  runId: z.string().min(1),
  parentConversationId: z.string().min(1),
  parentThreadId: z.string().nullable(),
  parentPartnerId: z.string().min(1),
  daemonSessionId: z.string().min(1),
  externalSessionId: z.string().nullable(),
  harness: HarnessIdSchema,
  role: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string().min(1),
  requestedModel: z.string().nullable().optional(),
  resolvedModel: z.string().min(1),
  modelSource: ManagedHarnessModelSourceSchema,
  effortLevel: EffortLevelSchema,
  permissionMode: RequiredNormalizedPermissionModeSchema,
  status: ManagedHarnessRunStatusSchema,
  brokerManaged: z.literal(true),
  prompt: z.string(),
  thinkingBuffer: z.string(),
  textBuffer: z.string(),
  toolCalls: z.array(NormalizedToolCallSchema),
  finalOutput: z.string().nullable(),
  errorMessage: z.string().nullable(),
  contextTokens: z.number().int().nonnegative(),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  launchCommand: HarnessLaunchCommandSchema.nullable().optional(),
  notifyOnComplete: z.boolean().optional(),
  completionNotifiedAt: z.string().nullable().optional(),
  affairKey: z.string().nullable().optional(),
  providerId: z.string().nullable().optional(),
  agyAccountId: z.string().nullable().optional(),
  geminiDir: z.string().nullable().optional(),
  modelResolutionKind: ManagedHarnessModelResolutionKindSchema.optional(),
  routeId: z.string().nullable().optional(),
  routeSourceKey: z.string().nullable().optional(),
});

export interface ManagedHarnessRunRecord {
  readonly runId: string;
  readonly parentConversationId: string;
  readonly parentThreadId: string | null;
  readonly parentPartnerId: string;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly harness: HarnessId;
  readonly role: string;
  readonly title: string;
  readonly cwd: string;
  readonly requestedModel?: string | null;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly effortLevel: EffortLevel;
  readonly permissionMode: SessionPermissionMode;
  readonly status: ManagedHarnessRunStatus;
  readonly brokerManaged: true;
  readonly prompt: string;
  readonly thinkingBuffer: string;
  readonly textBuffer: string;
  readonly toolCalls: NormalizedToolCall[];
  readonly finalOutput: string | null;
  readonly errorMessage: string | null;
  readonly contextTokens: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  readonly launchCommand?: HarnessLaunchCommand | null;
  readonly notifyOnComplete?: boolean;
  readonly completionNotifiedAt?: string | null;
  readonly affairKey?: string | null;
  readonly providerId?: string | null;
  readonly agyAccountId?: string | null;
  readonly geminiDir?: string | null;
  readonly modelResolutionKind?: ManagedHarnessModelResolutionKind;
  readonly routeId?: string | null;
  readonly routeSourceKey?: string | null;
}

export const SpawnManagedHarnessBodySchema = z.object({
  parentConversationId: z.string().trim().min(1).optional(),
  parentThreadId: z.string().trim().min(1).nullable().optional(),
  parentPartnerId: z.string().trim().min(1).optional(),
  harness: HarnessIdSchema.optional(),
  role: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
  cwd: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).nullable().optional(),
  providerId: z.string().trim().min(1).nullable().optional(),
  routeId: z.string().trim().min(1).nullable().optional(),
  accountId: z.string().trim().min(1).nullable().optional(),
  effort: EffortLevelSchema.optional(),
  permissionMode: NormalizedPermissionModeSchema,
  systemPrompt: z.string().optional(),
  agentName: z.string().trim().min(1).optional(),
  wait: z.boolean().optional(),
  timeoutMs: z.number().finite().positive().optional(),
  notifyOnComplete: z.boolean().optional(),
  affairKey: z.string().trim().min(1).nullable().optional(),
  callback: TaskCallbackRequestSchema.optional(),
});

export interface SpawnManagedHarnessInput {
  readonly parentConversationId: string;
  readonly parentThreadId?: string | null;
  readonly parentPartnerId?: string;
  readonly harness?: HarnessId;
  readonly role?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly cwd?: string;
  readonly model?: string | null;
  readonly providerId?: string | null;
  readonly routeId?: string | null;
  readonly accountId?: string | null;
  readonly effort?: EffortLevel;
  readonly permissionMode?: SessionPermissionMode;
  readonly systemPrompt?: string;
  readonly agentName?: string;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
  readonly notifyOnComplete?: boolean;
  readonly affairKey?: string | null;
  readonly resumeExternalSessionId?: string | null;
  readonly callback?: TaskCallbackRequest;
}

export interface ContinueManagedHarnessOptions {
  readonly model?: string | null;
  readonly effort?: EffortLevel | null;
  readonly harness?: HarnessId;
  readonly attachments?: readonly ImageAttachment[];
}

export const ContinueManagedHarnessBodySchema = z.object({
  text: z.string().max(100_000).default(''),
  model: z.string().trim().min(1).nullable().optional(),
  effort: EffortLevelSchema.nullable().optional(),
  harness: HarnessIdSchema.optional(),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
}).refine((d) => d.text.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
  message: 'Continuation text or attachments must be non-empty.',
});

export interface ContinueManagedHarnessResult {
  readonly outcome: 'steered' | 'continued';
  readonly runId: string;
  readonly run?: ManagedHarnessRunRecord;
  readonly steerResult?: SteerManagedHarnessResult;
}

export interface SteerManagedHarnessOptions {
  readonly queueOnFallback?: boolean;
  readonly attachments?: readonly ImageAttachment[];
}

export const SteerManagedHarnessBodySchema = z.object({
  text: z.string().max(100_000).default(''),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
}).refine((d) => d.text.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
  message: 'Steer text or attachments must be non-empty.',
});

export interface SteerManagedHarnessResult {
  readonly runId: string;
  readonly ok: boolean;
  readonly outcome: 'injected' | 'fallback_queued' | 'not_running';
  readonly reason?: string;
}

export interface DaemonManagedHarnessFacade {
  spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord>;
  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[];
  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined;
  steerManagedHarness(runId: string, text: string, options?: SteerManagedHarnessOptions): Promise<SteerManagedHarnessResult>;
  continueManagedHarness?(runId: string, text: string, options?: ContinueManagedHarnessOptions): Promise<ContinueManagedHarnessResult>;
  abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord>;
  waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]>;
}
