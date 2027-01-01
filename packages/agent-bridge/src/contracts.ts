/**
 * Purpose: Frozen upstream Zod schemas and TypeScript contracts for @multiagent/agent-bridge.
 * Context: Engine-decoupled partner compilation, MCP lifecycle warmup, daemon turn events, and Orca-style delegation.
 * Exports/Usage: Import schemas and types via '@multiagent/agent-bridge/contracts' or './contracts.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly compatible; no TypeScript enums or parameter properties) and zod.
 */
import { z } from 'zod';
import type { ExternalSkillSource } from './compiler/skill-projection-helper.ts';
import type {
  HarnessLaunchCommand, McpServerSpec, PartnerMcpConfig,
  PeerActivityItem, SessionRuntimeConfigPatch, TurnUsageMetrics,
} from './contracts-lease.ts';
import type {
  AgyAuthErrorDiagnostics, AgyForkCapabilities, AgyModelFallbackNotice,
  AgyReauthKind, ForkExternalSessionRequest, ForkExternalSessionResult,
} from './contracts-agy-1528.ts';
import { AvatarHueSchema, AvatarValueSchema } from './contracts-avatar.ts';

// Harness & Model Identifiers
export const HARNESS_IDS = ['agy', 'claude-code'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const HarnessIdSchema = z.enum(HARNESS_IDS);

export const MODEL_TIERS = ['flash_lite', 'flash', 'pro', 'inherit'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const ModelTierSchema = z.enum(MODEL_TIERS);

export const EFFORT_LEVELS = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const EffortLevelSchema = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const SESSION_PERMISSION_MODES = ['default', 'accept-edits', 'auto', 'bypass'] as const;
export const SessionPermissionModeSchema = z.enum(SESSION_PERMISSION_MODES).or(
  z.enum(['acceptEdits', 'bypassPermissions', 'plan']).transform((mode) => {
    if (mode === 'acceptEdits') return 'accept-edits' as const;
    return mode === 'plan' ? 'default' as const : 'bypass' as const;
  }),
);
export type SessionPermissionMode = z.infer<typeof SessionPermissionModeSchema>;

export const SESSION_AGENT_MODES = ['main-agent', 'custom-partner'] as const;
export const SessionAgentModeSchema = z.enum(SESSION_AGENT_MODES);
export type SessionAgentMode = 'main-agent' | 'custom-partner';

export const SESSION_ROLES = ['primary', 'companion_distiller', 'subagent', 'routine', 'ephemeral'] as const;
export const SessionRoleSchema = z.enum(SESSION_ROLES);
export type SessionRole = (typeof SESSION_ROLES)[number];

export const DISTILL_MODES = ['auto', 'off'] as const;
export const DistillModeSchema = z.enum(DISTILL_MODES);
export type DistillMode = (typeof DISTILL_MODES)[number];

export { PeerActivityItemSchema, SessionRuntimeConfigPatchSchema, TurnUsageMetricsSchema } from './contracts-lease.ts';
export type { PeerActivityItem, SessionRuntimeConfigPatch, TurnUsageMetrics } from './contracts-lease.ts';

// ---------------------------------------------------------------------------
// Folder-per-Partner Source Schemas
// ---------------------------------------------------------------------------

export const PartnerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-_]{0,62}$/);

export const HarnessModelsSchema = z.record(HarnessIdSchema, z.string().min(1));

export const PassiveModelsConfigSchema = z.object({
  agy: ModelTierSchema.nullable().optional(),
  'claude-code': z.string().trim().min(1).nullable().optional(),
});
export type PassiveModelsConfig = z.infer<typeof PassiveModelsConfigSchema>;

export const SkillGrantPolicySchema = z.object({
  enabled: z.boolean(),
  pinned: z.boolean().optional(),
});
export type SkillGrantPolicy = z.infer<typeof SkillGrantPolicySchema>;

export const PartnerManifestSchema = z.object({
  id: PartnerIdSchema,
  name: z.string().min(1),
  description: z.string(),
  modelTier: ModelTierSchema.default('inherit'),
  harnessModels: HarnessModelsSchema.optional(),
  subagentModels: HarnessModelsSchema.optional(),
  passiveModels: PassiveModelsConfigSchema.optional(),
  defaultHarness: HarnessIdSchema.optional(),
  defaultModel: z.string().min(1).optional(),
  defaultEffort: EffortLevelSchema.optional(),
  ultracode: z.boolean().optional(),
  fastMode: z.boolean().optional(),
  fallbackModels: z.array(z.string().min(1)).optional(),
  defaultPermissionMode: SessionPermissionModeSchema.optional(),
  mainAgent: z.boolean().default(true),
  subagent: z.boolean().default(true),
  inheritCustomizations: z.literal(false).default(false),
  nativeTools: z.array(z.string().min(1)),
  skillMode: z.literal('allowlist').default('allowlist'),
  skills: z.array(z.string().min(1)).default([]),
  skillGrants: z.record(z.string().min(1), SkillGrantPolicySchema).optional(),
  delegatesTo: z.array(z.string().min(1)).optional(),
  mcpMode: z.literal('allowlist').default('allowlist'),
  mcpServers: z.array(z.string().min(1)),
  mbotControlEnabled: z.boolean().optional(),
  guideOnly: z.boolean().optional(),
  internalOnly: z.boolean().optional(),
  avatar: AvatarValueSchema.optional(),
  avatarColor: AvatarHueSchema.optional(),
  tags: z.array(z.string().min(1)).optional(),
});
export type PartnerManifest = z.infer<typeof PartnerManifestSchema>;
export { HttpMcpServerSpecSchema, McpServerSpecSchema, PartnerMcpConfigSchema, StdioMcpServerSpecSchema } from './contracts-lease.ts';
export type { HttpMcpServerSpec, McpServerSpec, PartnerMcpConfig, StdioMcpServerSpec } from './contracts-lease.ts';

export interface PartnerSourceBundle {
  partnerDir: string;
  manifest: PartnerManifest;
  soulMarkdown: string;
  mcpConfig: PartnerMcpConfig;
  privateSkillDirs: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Capability Snapshot & Compiler Contracts (PartnerCompiler)
// ---------------------------------------------------------------------------

export interface ResolvedSkillGrant {
  name: string;
  source: 'private' | 'shared';
  sourceDir: string;
  relativeMountPath: string;
  contentSha256: string;
  pinned?: boolean;
  description?: string;
}

export interface ResolvedMcpGrant {
  name: string;
  source: 'private' | 'shared';
  transport: 'http' | 'stdio';
  spec: McpServerSpec;
  configSha256: string;
}

export interface PartnerRuntimeSnapshot {
  partnerId: string;
  harness: HarnessId;
  soulSha256: string;
  allowedNativeTools: string[];
  resolvedSkills: ResolvedSkillGrant[];
  resolvedMcpServers: ResolvedMcpGrant[];
  runtimeEpochSha256: string;
  createdAt: string;
}

export interface SubagentDispatchSpec {
  typeName: string;
  description: string;
  systemPrompt: string;
  model: ModelTier;
  enableWriteTools: boolean;
  enableMcpTools: boolean;
}

export interface AgyAgentFrontmatter {
  name: string;
  description: string;
  mainAgent: boolean;
  subagent: boolean;
  model?: ModelTier;
  inheritCustomizations: false;
  tools: string[];
  agents?: string[];
  skills: string[];
  mcpServers: Array<{ name: string; command?: string; args?: string[]; url?: string }>;
}

export const AgentsRegistryEntrySchema = z.object({
  path: z.string().min(1),
  include_only: z.array(z.string().min(1)).optional(),
  exclude: z.array(z.string().min(1)).optional(),
});

export const AgentsRegistryConfigSchema = z.object({
  entries: z.array(AgentsRegistryEntrySchema),
  inherits: z.array(z.string().min(1)).optional(),
});

export type AgentsRegistryConfig = z.infer<typeof AgentsRegistryConfigSchema>;

export interface CompilePartnerOptions {
  partnerDir: string;
  workspaceRoot: string;
  compiledRootDir?: string;
  sharedSkillsRootDir?: string;
  externalSkills?: readonly ExternalSkillSource[];
  sharedMcpPool?: Record<string, McpServerSpec>;
  registerAgentsJson?: 'workspace' | 'custom' | 'none';
  customAgentsJsonPath?: string;
  runtimeAgyDir?: string;
  runtimeClaudeDir?: string;
  peerPartnerBundles?: readonly PartnerSourceBundle[];
  defaultPassiveModels?: PassiveModelsConfig | null;
}

export interface CompiledPartnerArtifact {
  partnerId: string;
  harness: HarnessId;
  harnessModel?: string;
  readonly useDefaultAgent?: boolean;
  readonly manifest?: PartnerManifest;
  compiledFilePath: string;
  compiledSkillsDir: string;
  compiledPluginDir?: string;
  agentsRegistryPath?: string;
  addDirs?: string[];
  systemPromptFile?: string;
  agentsRosterFile?: string;
  subagentSpec: SubagentDispatchSpec;
  snapshot: PartnerRuntimeSnapshot;
}

export interface PartnerCompiler {
  readonly harness: HarnessId;
  compile(options: CompilePartnerOptions): Promise<CompiledPartnerArtifact>;
}

// ---------------------------------------------------------------------------
// ToolGateway, MCP Warmup & Event Normalization Contracts
// ---------------------------------------------------------------------------

export interface RuntimeMcpBinding {
  name: string;
  transport: 'http' | 'stdio';
  effectiveSpec: McpServerSpec;
  warmedUp: boolean;
  fallbackUsed: boolean;
}

export interface PreparedMcpGatewaySession {
  partnerId: string;
  activeBindings: RuntimeMcpBinding[];
  blockedServers: Array<{ name: string; reason: string }>;
  dispose(): Promise<void>;
}

export interface McpLifecycleManager {
  preparePartnerSession(snapshot: PartnerRuntimeSnapshot, options?: { warmupTimeoutMs?: number }): Promise<PreparedMcpGatewaySession>;
}

export interface SubagentChildToolCall {
  toolCallId: string;
  canonicalName: string;
  kind: 'mcp' | 'native';
  serverName?: string;
  toolName: string;
  summary?: string;
  arguments: Record<string, unknown>;
  status: 'pending' | 'running' | 'completed' | 'failed';
  output?: string;
  subagent?: SubagentTrajectory;
}

export interface SubagentTrajectory {
  agentId?: string;
  subagentType?: string;
  description?: string;
  model?: string;
  status?: 'pending' | 'running' | 'completed' | 'failed';
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  thinking?: string;
  finalOutput?: string;
  toolCalls?: SubagentChildToolCall[];
  parentToolCallId?: string;
  harness?: HarnessId;
  depth?: number;
  prompt?: string;
  textBuffer?: string;
}

export const SubagentChildToolCallSchema: z.ZodType<SubagentChildToolCall> = z.object({
  toolCallId: z.string().min(1),
  canonicalName: z.string().min(1),
  kind: z.enum(['mcp', 'native']),
  serverName: z.string().min(1).optional(),
  toolName: z.string().min(1),
  summary: z.string().min(1).optional(),
  arguments: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  output: z.string().optional(),
  subagent: z.lazy(() => SubagentTrajectorySchema).optional(),
});

export const SubagentTrajectorySchema: z.ZodType<SubagentTrajectory> = z.object({
  agentId: z.string().optional(),
  subagentType: z.string().optional(),
  description: z.string().optional(),
  model: z.string().optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed']).optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  thinking: z.string().optional(),
  finalOutput: z.string().optional(),
  toolCalls: z.array(SubagentChildToolCallSchema).optional(),
  parentToolCallId: z.string().optional(),
  harness: HarnessIdSchema.optional(),
  depth: z.number().int().nonnegative().optional(),
  prompt: z.string().optional(),
  textBuffer: z.string().optional(),
});

export const NormalizedToolCallSchema = z.object({
  toolCallId: z.string().min(1),
  canonicalName: z.string().min(1),
  kind: z.enum(['mcp', 'native']),
  serverName: z.string().min(1).optional(),
  toolName: z.string().min(1),
  summary: z.string().min(1).optional(),
  arguments: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  output: z.unknown().optional(),
  subagent: SubagentTrajectorySchema.optional(),
});
export type NormalizedToolCall = z.infer<typeof NormalizedToolCallSchema>;

// ---------------------------------------------------------------------------
// Daemon-Ready Turn Events & HarnessAdapter Contracts
// ---------------------------------------------------------------------------

export type SteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

export type PermissionPolicy = 'ask' | 'auto-allow';
export const UserQuestionPolicySchema = z.enum(['allow', 'block_to_lead', 'auto_cancel']);
export type UserQuestionPolicy = z.infer<typeof UserQuestionPolicySchema>;
export const BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE = 'Interactive user questions (ask_question / AskUserQuestion) are disabled for group specialists and dispatched workers. Escalate decisions, scope requests, or blockers to your Lead via tools.ask_lead({ jobId, question, context, options }) (or include them in your structured handoff to Lead) instead of asking the user directly.';

export interface PermissionOption { optionId: string; name: string; kind?: string; }
export interface PermissionQuestionOption { label: string; description?: string; }
export interface PermissionQuestionItem { question: string; header?: string; options: PermissionQuestionOption[]; multiSelect?: boolean; maxSelections?: number; }
export interface PermissionResponseInput { requestId: string; optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string; }

export interface NormalizedTurnEventBase {
  seq: number;
  sessionId: string;
  turnId: string;
  partnerId: string;
  timestamp: string;
  isReplay?: boolean;
}

export type NormalizedTurnEvent = NormalizedTurnEventBase &
  (
    | { kind: 'turn_started'; promptText: string }
    | { kind: 'text_delta'; delta: string; textPhase?: 'progress' | 'final'; segmentIndex?: number }
    | { kind: 'thinking_delta'; delta: string }
    | { kind: 'tool_call'; call: NormalizedToolCall }
    | { kind: 'tool_call_update'; call: NormalizedToolCall }
    | { kind: 'steer_applied'; text: string; outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }
    | { kind: 'permission_requested'; requestId: string; toolName: string; summary: string; options: PermissionOption[]; questions?: PermissionQuestionItem[]; autoResolved?: boolean }
    | { kind: 'permission_resolved'; requestId: string; outcome: 'selected' | 'cancelled'; optionId?: string; reason?: string; explanation?: string; diagnostic?: { readonly code: string; readonly reason: string; readonly explanation: string; readonly toolName: string } }
    | { kind: 'turn_completed'; stopReason: string; usage?: TurnUsageMetrics; acpMessageId?: string; modelFallbackNotice?: AgyModelFallbackNotice; progressText?: string; finalText?: string }
    | { kind: 'turn_error'; code: string; message: string; reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics }
    | { kind: 'status_notice'; subtype: string; message: string; metadata?: Record<string, unknown> }
  );

export type SessionRunState = 'idle' | 'running' | 'closed' | 'errored';

export interface DaemonSessionStateSnapshot {
  sessionId: string;
  partnerId: string;
  harness: HarnessId;
  cwd: string;
  state: SessionRunState;
  activeTurnId?: string;
  latestSeq: number;
  runtimeEpochSha256: string;
  driftDetected: boolean;
  updatedAt: string;
}

export interface OpenPartnerSessionRequest {
  sessionId?: string;
  readonly daemonSessionId?: string;
  resumeExternalSessionId?: string;
  readonly forkSession?: boolean;
  readonly forkExternalSessionId?: string;
  readonly forkAtMessageId?: string;
  artifact: CompiledPartnerArtifact;
  cwd: string;
  env?: Record<string, string>;
  warmupTimeoutMs?: number;
  permissionPolicy?: PermissionPolicy;
  readonly userQuestionPolicy?: UserQuestionPolicy;
  readonly useDefaultAgent?: boolean;
  readonly sessionMode?: SessionAgentMode;
  readonly sessionRole?: SessionRole;
  readonly modelOverride?: string;
  readonly effortLevel?: EffortLevel;
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: SessionPermissionMode;
  readonly binaryPathOverride?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly appDataDir?: string;
  readonly geminiDir?: string;
  readonly replayBufferCapacity?: number;
  readonly sessionName?: string;
}

export const ImageAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(160).optional(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  dataBase64: z.string().min(1).max(12_000_000),
});

export type ImageAttachment = z.infer<typeof ImageAttachmentSchema>;

export interface HarnessSessionHandle {
  readonly sessionId: string;
  readonly externalSessionId?: string;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  readonly forkCapabilities?: AgyForkCapabilities;
  readonly modelFallbackNotice?: AgyModelFallbackNotice;
  readonly userQuestionPolicy?: UserQuestionPolicy;
  getState(): DaemonSessionStateSnapshot;
  forkExternalSession?(request: ForkExternalSessionRequest): Promise<ForkExternalSessionResult>;
  sendPrompt(input: { turnId?: string; text: string; attachments?: readonly ImageAttachment[] }): Promise<{ turnId: string }>;
  steer(input: { text: string; attachments?: readonly ImageAttachment[] }): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>;
  respondPermission(input: PermissionResponseInput): Promise<void>;
  updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle>;
}

// ---------------------------------------------------------------------------
// Orca-Style Inter-Partner Orchestration Contracts
// ---------------------------------------------------------------------------

export type MessageDeliveryMode = 'queue' | 'steer';

export type WakeKind = 'resumed' | 'already-active' | 'queued' | 'steered';

export interface CallerProvenance {
  callerId: string;
  callerKind: 'lead' | 'root_worker' | 'nested_subagent';
  attested: boolean;
}

export interface QueuedPartnerMessage {
  messageId: string;
  senderId: string;
  recipientId: string;
  text: string;
  attachments?: readonly ImageAttachment[];
  deliveryMode: MessageDeliveryMode;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationReceipt {
  recipientId: string;
  wakeKind: WakeKind;
  queuedMessageId?: string;
  steerFallbackReason?: SteerFallbackReason;
  queueDepth: number;
  otherQueuedPreviews: string[];
}

export interface InterruptReceipt {
  recipientId: string;
  stopOutcome: 'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unsupported';
  replacementMessageId?: string;
  queuePaused: boolean;
}

export {
  DEFAULT_HOT_LEASE_IDLE_MS, DEFAULT_HOT_LEASE_TOKEN_WATERMARK, SessionLeasePolicySchema,
  buildHarnessLaunchCommand, evaluateSessionLease, formatShellCommand, redactEnvForLaunch,
} from './contracts-lease.ts';
export type {
  BuildHarnessLaunchCommandInput, HarnessLaunchCommand, SessionLeaseDecision,
  SessionLeaseEvaluationInput, SessionLeasePolicy, SessionLeaseState,
} from './contracts-lease.ts';
export { AGY_REAUTH_KINDS } from './contracts-agy-1528.ts';
export type {
  AgyAuthErrorDiagnostics, AgyForkCapabilities, AgyModelFallbackNotice,
  AgyReauthKind, ForkExternalSessionRequest, ForkExternalSessionResult,
} from './contracts-agy-1528.ts';
export * from './contracts-avatar.ts';
