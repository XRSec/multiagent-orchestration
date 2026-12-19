/**
 * Purpose: Frozen domain, persistence, HTTP facade, and SSE stream contracts for @multiagent/daemon-server.
 * Context: Separates persistent multi-partner daemon orchestration from HTTP/SSE transport and Web UI clients.
 * Exports/Usage: Import types and Zod input schemas via '@multiagent/daemon-server/contracts' or './contracts.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  EffortLevelSchema, HarnessIdSchema, ImageAttachmentSchema, ModelTierSchema, NullableAvatarHueSchema, NullableAvatarValueSchema, PartnerIdSchema,
  PassiveModelsConfigSchema, SessionAgentModeSchema, SessionPermissionModeSchema, SkillGrantPolicySchema,
  type AvatarHue, type DelegationReceipt, type EffortLevel, type HarnessId, type HarnessLaunchCommand, type ImageAttachment, type MessageDeliveryMode,
  type ModelTier, type NormalizedTurnEvent, type PassiveModelsConfig, type PermissionOption,
  type SessionAgentMode, type SessionPermissionMode, type SkillGrantPolicy, type SteerFallbackReason, type WakeKind,
} from '@multiagent/agent-bridge/contracts';
import type { ImportCandidateSummary } from './imports/types.ts';
import type {
  ConversationRuntimeConfig, EmptyTrashResult, EngineRuntimeStatus, EnginesStatusSnapshot,
  ImportAntigravityTokenInput, ImportAntigravityTokenResult, ImportClaudeConfigInput,
  ImportClaudeConfigResult, LocalClaudeProviderSummary, ModelsCatalogResponse,
  UpdateConversationRuntimeConfigInput, UpdateEnginePathsInput,
} from './contracts-engines.ts';
import type { DaemonPhase7Facade, PartnerDetailWithGrantsRecord, UpsertPartnerWithGrantsInput } from './contracts-phase7.ts';
import type { DaemonManagedHarnessFacade, ManagedHarnessRunRecord } from './contracts-managed-harness.ts';
import { TaskCallbackRequestSchema, type CallbackRegistrationResult, type DaemonCallbacksFacade, type DeletePartnerResult, type ExecuteImportInput, type UpdateWorkbenchSettingsInput, type WorkbenchSettings } from './contracts-settings.ts';
import type { DaemonCompanionFacade } from './contracts-companion.ts';
import type { DaemonExpertRuntimeFacade } from './contracts-expert-runtime.ts';
import type { ConversationQueueItem, DaemonHistoryActionsFacade, GroupWakeRecord } from './contracts-history-actions.ts';
import type { TurnTrajectorySegment } from './orchestrator/turn-segments.ts';
import type { DaemonBundledPartnersFacade } from './contracts-partner-bundled.ts';
import type { CreateRoutineInput, RoutineRecord, UpdateRoutineInput } from './contracts-routine.ts';
import type { DaemonSideQuestionFacade, UpdateConversationMetaInput as UpdateConversationInput } from './contracts-btw.ts';
import type { DaemonWorkflowBlackboardFacade, WorkflowUpdatedStreamPayload } from './contracts-workflow.ts';
import type { DaemonGroupSettingsFacade } from './contracts-group-settings.ts';
import type { DaemonBundledGroupsFacade } from './contracts-group-bundled.ts';
import type { DaemonMediaFacade } from './contracts-media.ts';
import { ConversationOriginSchema, DistillModeSchema, type DaemonMcpCallerFacade } from './contracts-mcp.ts';
import type { DaemonNotificationsFacade, NotificationStreamPayload } from './contracts-notifications.ts';
import type { DaemonDispatchJobsFacade, DispatchJobsUpdatedStreamPayload } from './contracts-dispatch.ts';
import type { DaemonSourceSessionFacade } from './contracts-source-session.ts';

export * from './contracts-settings.ts';
export * from './contracts-engines.ts';
export * from './contracts-phase7.ts';
export * from './contracts-managed-harness.ts';
export * from './contracts-companion.ts';
export * from './contracts-expert-runtime.ts';
export * from './contracts-history-actions.ts';
export * from './contracts-partner-bundled.ts';
export * from './contracts-routine.ts';
export * from './contracts-btw.ts';
export * from './contracts-mcp.ts';
export * from './contracts-workflow.ts';
export * from './contracts-group-settings.ts';
export * from './contracts-group-bundled.ts';
export * from './contracts-media.ts';
export * from './contracts-notifications.ts';
export * from './contracts-dispatch.ts';
export * from './contracts-source-session.ts';
export { UpdateConversationMetaInputSchema as UpdateConversationInputSchema, type UpdateConversationMetaInput as UpdateConversationInput } from './contracts-btw.ts';
export type { MessageProcessSummary, MessageTrajectoryReadResult, MessageTrajectoryRef, SessionTrajectoryReadResult, SessionTrajectoryTurn } from './imports/trajectory-cache-reader.ts';

// Partner Registry & Conversation Domain Primitives

export const CONVERSATION_KINDS = ['dm', 'group'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];
export const ConversationKindSchema = z.enum(CONVERSATION_KINDS);
export const GROUP_REPLY_MODES = ['lead', 'mentioned', 'all'] as const;
export type GroupReplyMode = (typeof GROUP_REPLY_MODES)[number];
export const GroupReplyModeSchema = z.enum(GROUP_REPLY_MODES);
export const MEMBER_ROLES = ['lead', 'specialist'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const MemberRoleSchema = z.enum(MEMBER_ROLES);
export const SENDER_KINDS = ['user', 'partner', 'system'] as const;
export type SenderKind = (typeof SENDER_KINDS)[number];
export const SenderKindSchema = z.enum(SENDER_KINDS);
export const MESSAGE_DELIVERY_MODES = ['queue', 'steer'] as const satisfies readonly MessageDeliveryMode[];
export const MessageDeliveryModeSchema = z.enum(MESSAGE_DELIVERY_MODES);
export const TASK_HANDOFF_STATUSES = ['queued', 'running', 'steered', 'completed', 'failed', 'cancelled'] as const;
export type TaskHandoffStatus = (typeof TASK_HANDOFF_STATUSES)[number];
export const TaskHandoffStatusSchema = z.enum(TASK_HANDOFF_STATUSES);

export const RegisteredPartnerRecordSchema = z.object({
  partnerId: PartnerIdSchema,
  name: z.string().min(1),
  description: z.string(),
  defaultHarness: HarnessIdSchema,
  modelTier: ModelTierSchema,
  passiveModels: PassiveModelsConfigSchema.nullable().optional(),
  allowedTools: z.array(z.string()),
  skills: z.array(z.string()),
  skillGrants: z.record(z.string().min(1), SkillGrantPolicySchema).optional(),
  delegatesTo: z.array(z.string().min(1)).optional(),
  mcpServers: z.array(z.string()),
  mbotControlEnabled: z.boolean().optional(),
  guideOnly: z.boolean().optional(),
  avatar: NullableAvatarValueSchema.optional(),
  avatarColor: NullableAvatarHueSchema.optional(),
  runtimeEpochSha256: z.string().min(1),
  updatedAt: z.string().min(1),
});

export interface RegisteredPartnerRecord {
  partnerId: string;
  name: string;
  description: string;
  defaultHarness: HarnessId;
  modelTier: ModelTier;
  passiveModels?: PassiveModelsConfig | null;
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  ultracode?: boolean;
  fallbackModels?: string[];
  defaultPermissionMode?: SessionPermissionMode;
  mainAgent?: boolean;
  subagent?: boolean;
  allowedTools: string[];
  skills: string[];
  skillGrants?: Record<string, SkillGrantPolicy>;
  delegatesTo?: string[];
  mcpServers: string[];
  readonly mbotControlEnabled?: boolean;
  readonly guideOnly?: boolean;
  avatar?: string | null;
  avatarColor?: AvatarHue | null;
  runtimeEpochSha256: string;
  updatedAt: string;
}

export interface ConversationMemberRecord {
  conversationId: string;
  partnerId: string;
  harness: HarnessId;
  role: MemberRole;
  position: number;
  lastSeenSeq: number;
}

export interface ConversationRecord {
  id: string;
  kind: ConversationKind;
  title: string;
  replyMode: GroupReplyMode;
  cwd: string;
  keepAlive: boolean;
  dedicatedPartnerId?: string | null;
  readonly members: ConversationMemberRecord[];
  readonly runtimeConfig?: ConversationRuntimeConfig;
  readonly agentMode?: SessionAgentMode;
  readonly modelOverride?: string;
  readonly effortLevel?: EffortLevel;
  readonly ultracode?: boolean;
  readonly permissionMode?: SessionPermissionMode;
  archivedAt: string | null;
  trashedAt: string | null;
  meta?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface DeleteConversationResult {
  readonly deletedId: string;
  readonly mode: 'trashed' | 'permanent';
  readonly conversation?: ConversationRecord;
}

export interface TopicThreadRecord {
  readonly runtimeConfig?: ConversationRuntimeConfig;
  id: string;
  conversationId: string;
  threadRootId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface PartnerScopeSessionRecord {
  scopeKey: string;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  harness: HarnessId;
  daemonSessionId: string;
  externalSessionId?: string;
  readonly agyAccountId?: string | null;
  runtimeEpochSha256: string;
  launchCommand?: HarnessLaunchCommand;
  updatedAt: string;
}

// Messages, Permission Tickets, Task Handoffs & Routines
export interface ChatMessageRecord {
  rowId: number;
  id: string;
  streamSeq: number;
  conversationId: string;
  threadId: string | null;
  senderKind: SenderKind;
  senderId: string;
  content: string;
  mentions: string[];
  clientMsgId?: string;
  turnId?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

export interface PermissionTicketRecord {
  requestId: string;
  daemonSessionId: string;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  toolName: string;
  summary: string;
  options: PermissionOption[];
  questions?: import('@multiagent/agent-bridge/contracts').PermissionQuestionItem[];
  status: 'pending' | 'selected' | 'cancelled';
  selectedOptionId?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface TaskHandoffRecord {
  handoffId: string;
  conversationId: string;
  threadId: string | null;
  fromPartnerId: string;
  toPartnerId: string;
  objective: string;
  deliveryMode: MessageDeliveryMode;
  status: TaskHandoffStatus;
  wakeKind?: WakeKind;
  queuedMessageId?: string;
  resultSummary?: string;
  createdAt: string;
  updatedAt: string;
}

// Unified Daemon Stream Envelope
export type DaemonStreamPayload =
  | { type: 'turn_event'; daemonSessionId: string; event: NormalizedTurnEvent }
  | { type: 'message_created'; message: ChatMessageRecord }
  | { type: 'partner_skipped'; partnerId: string; reason: 'not_mentioned' | 'no_reply_suppressed' }
  | { type: 'permission_ticket'; ticket: PermissionTicketRecord }
  | { type: 'handoff_updated'; handoff: TaskHandoffRecord }
  | { type: 'routine_triggered'; routineId: string; conversationId: string; suppressedIdle?: boolean }
  | { type: 'managed_harness_updated'; run: ManagedHarnessRunRecord }
  | { type: 'conversation_upserted'; conversation: ConversationRecord }
  | { type: 'conversation_deleted'; conversationId: string }
  | { type: 'queue_updated'; conversationId: string; threadId: string | null; items: ConversationQueueItem[] }
  | { type: 'group_wake_updated'; conversationId: string; threadId: string | null; wakes: GroupWakeRecord[] }
  | { type: 'messages_rewound'; conversationId: string; threadId: string | null; targetMessageId: string; includeTarget: boolean; removedMessageIds: string[]; restoredFiles: string[] }
  | NotificationStreamPayload
  | WorkflowUpdatedStreamPayload
  | DispatchJobsUpdatedStreamPayload;

export interface DaemonStreamEnvelope {
  seq: number;
  conversationId?: string;
  threadId?: string | null;
  timestamp: string;
  isReplay?: boolean;
  payload: DaemonStreamPayload;
}

// Validated Command & Mutation Input Schemas
export const CreateConversationMemberInputSchema = z.object({
  partnerId: PartnerIdSchema,
  harness: HarnessIdSchema.optional(),
  role: MemberRoleSchema.default('specialist'),
});

export const CreateConversationInputSchema = z
  .object({
    id: z.string().min(1).optional(),
    kind: ConversationKindSchema,
    title: z.string().trim().min(1).max(200),
    replyMode: GroupReplyModeSchema.optional(),
    cwd: z.string().trim().min(1),
    extraDirs: z.array(z.string().trim().min(1)).max(16).optional(),
    keepAlive: z.boolean().default(true),
    dedicatedPartnerId: z.string().trim().min(1).nullable().optional(),
    members: z.array(CreateConversationMemberInputSchema).default([]),
    agentMode: SessionAgentModeSchema.optional(),
    harness: HarnessIdSchema.optional(),
    defaultHarness: HarnessIdSchema.optional(),
    partnerIds: z.array(PartnerIdSchema).optional(),
    modelOverride: z.string().nullable().optional(),
    effortLevel: EffortLevelSchema.nullable().optional(),
    ultracode: z.boolean().optional(),
    permissionMode: SessionPermissionModeSchema.nullable().optional(),
    origin: ConversationOriginSchema.optional(),
    initiatorId: z.string().trim().min(1).max(160).optional(), distillMode: DistillModeSchema.optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (d) =>
      d.agentMode === 'main-agent' ||
      d.members.length >= 1 ||
      (d.partnerIds !== undefined && d.partnerIds.length >= 1),
    { message: 'Conversation requires at least 1 member unless agentMode is "main-agent".' },
  );

export type CreateConversationInput = z.input<typeof CreateConversationInputSchema>;

export const CreateThreadInputSchema = z.object({
  id: z.string().min(1).optional(),
  conversationId: z.string().min(1),
  threadRootId: z.string().min(1),
  title: z.string().trim().min(1).max(200),
});

export type CreateThreadInput = z.input<typeof CreateThreadInputSchema>;

export const PostConversationMessageInputSchema = z
  .object({
    conversationId: z.string().min(1),
    threadId: z.string().min(1).nullable().optional(),
    content: z.string().max(100_000).default(''),
    attachments: z.array(ImageAttachmentSchema).max(6).optional(),
    clientMsgId: z.string().min(1).optional(),
    senderId: z.string().min(1).optional(),
    mentions: z.array(PartnerIdSchema).optional(),
    requestedSkills: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
    deliveryMode: MessageDeliveryModeSchema.optional(),
    harness: HarnessIdSchema.optional(),
    modelOverride: z.string().nullable().optional(),
    effortLevel: EffortLevelSchema.nullable().optional(),
    ultracode: z.boolean().optional(),
    permissionMode: SessionPermissionModeSchema.nullable().optional(),
    callerKind: ConversationOriginSchema.optional(), callerId: z.string().trim().min(1).max(160).optional(), callback: TaskCallbackRequestSchema.optional(),
  })
  .refine((d) => d.content.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
    message: 'Message must include non-empty content or at least one image attachment.',
  });

export type PostConversationMessageInput = z.input<typeof PostConversationMessageInputSchema>;

export const CreateTaskHandoffInputSchema = z.object({
  conversationId: z.string().min(1),
  threadId: z.string().min(1).nullable().optional(),
  fromPartnerId: PartnerIdSchema,
  toPartnerId: PartnerIdSchema,
  objective: z.string().trim().min(1),
  deliveryMode: MessageDeliveryModeSchema.default('queue'),
});

export type CreateTaskHandoffInput = z.input<typeof CreateTaskHandoffInputSchema>;

export interface ListMessagesInput {
  conversationId: string; threadId?: string | null; afterRowId?: number;
  beforeRowId?: number; latest?: boolean; limit?: number;
}

export interface MessagesPageResult {
  readonly messages: ChatMessageRecord[];
  readonly hasMore: boolean;
  readonly oldestRowId: number | null;
  readonly newestRowId: number | null;
}

// REST / Orchestration Service Facade Contract
export interface ExecuteImportResult {
  readonly conversation: ConversationRecord;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly useDefaultAgent: boolean;
  readonly detectedAgent: string | null;
  readonly model: string | null;
  readonly importedMessageCount: number;
  readonly importedToolCallCount: number;
  readonly pendingImportHandoff: boolean;
}

export interface DaemonStopOptions {
  killSessions?: boolean;
  shutdownSessions?: boolean;
}

export interface MessageDispatchResult {
  partnerId: string;
  action: 'woken' | 'queued' | 'steered' | 'skipped';
  receipt?: DelegationReceipt;
  reason?: string;
}

export interface BrokerHealthSnapshot {
  enabled: boolean;
  healthy: boolean;
  status: 'running' | 'offline' | 'in-process';
  pid: number | null;
  url: string | null;
  activeSessions: number;
  startedAt?: string | null;
}

export interface DaemonHealthSnapshot {
  ok: true;
  keepDaemonAlive: boolean;
  daemonPid: number;
  activeSessions: number;
  runningTurns?: number;
  activeManagedRuns?: number;
  activeDispatchJobs?: number;
  latestSeq: number;
  partnerCount: number;
  version?: string;
  stateDir?: string;
  logPath?: string;
  listenPort?: number;
  bindHost?: string;
  broker: BrokerHealthSnapshot;
}

export const RestartBrokerInputSchema = z.object({
  force: z.boolean().optional(),
});

export type RestartBrokerInput = z.input<typeof RestartBrokerInputSchema>;

export interface RestartBrokerResult {
  restarted: true;
  previousPid: number | null;
  brokerPid: number | null;
  activeSessions: number;
}

export interface RestartDaemonResult {
  restarting: true;
  previousPid: number;
  brokerPreserved: true;
}

export interface DaemonServiceFacade extends DaemonPhase7Facade, DaemonManagedHarnessFacade, DaemonCompanionFacade, DaemonExpertRuntimeFacade, DaemonHistoryActionsFacade, DaemonBundledPartnersFacade, DaemonSideQuestionFacade, DaemonMcpCallerFacade, DaemonNotificationsFacade, DaemonDispatchJobsFacade, DaemonSourceSessionFacade, DaemonCallbacksFacade {
  readonly workflowBlackboard?: DaemonWorkflowBlackboardFacade;
  readonly groupSettings?: DaemonGroupSettingsFacade;
  readonly bundledGroups?: DaemonBundledGroupsFacade;
  readonly media?: DaemonMediaFacade;
  getHealth(): DaemonHealthSnapshot;
  restartBroker?(options?: { force?: boolean }): Promise<RestartBrokerResult>;
  getSettings(): WorkbenchSettings;
  updateSettings(input: UpdateWorkbenchSettingsInput): WorkbenchSettings;
  getEnginesStatus(options?: { refresh?: boolean }): Promise<EnginesStatusSnapshot>;
  updateEnginePaths(input: UpdateEnginePathsInput): Promise<EnginesStatusSnapshot>;
  importAntigravityToken(input: ImportAntigravityTokenInput): Promise<ImportAntigravityTokenResult>;
  resetAntigravityAuth(): Promise<EnginesStatusSnapshot & { readonly status: EngineRuntimeStatus }>;
  listLocalClaudeProviders(): Promise<LocalClaudeProviderSummary[]>;
  importClaudeConfig(input: ImportClaudeConfigInput): Promise<ImportClaudeConfigResult>;
  getModelsCatalog(options?: { refresh?: boolean }): Promise<ModelsCatalogResponse>;
  listPartners(): RegisteredPartnerRecord[];
  reloadPartners(): Promise<RegisteredPartnerRecord[]>;
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord>;
  getPartnerDetail(partnerId: string): Promise<PartnerDetailWithGrantsRecord>;
  createPartner(input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord>;
  updatePartner(partnerId: string, input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord>;
  deletePartner(partnerId: string): Promise<DeletePartnerResult>;
  listConversations(): ConversationRecord[];
  getConversation(conversationId: string): ConversationRecord | undefined;
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  updateConversation(conversationId: string, input: UpdateConversationInput): Promise<ConversationRecord>;
  deleteConversation(conversationId: string, options?: { permanent?: boolean }): Promise<DeleteConversationResult>;
  emptyConversationTrash(): Promise<EmptyTrashResult>;
  updateConversationRuntimeConfig(
    conversationId: string,
    patch: UpdateConversationRuntimeConfigInput,
  ): Promise<ConversationRecord>;
  updateThreadRuntimeConfig(conversationId: string, threadId: string, patch: UpdateConversationRuntimeConfigInput): Promise<TopicThreadRecord>;
  listThreads(conversationId: string): TopicThreadRecord[];
  createThread(input: CreateThreadInput): TopicThreadRecord;
  listMessages(input: ListMessagesInput): ChatMessageRecord[];
  postMessage(input: PostConversationMessageInput): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[]; callbackRegistration?: CallbackRegistrationResult }>;
  steerSession(daemonSessionId: string, text: string, attachments?: readonly ImageAttachment[]): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>;
  abortSession(daemonSessionId: string): Promise<void>;
  listPendingPermissions(conversationId?: string): PermissionTicketRecord[];
  listActiveTurns?(conversationId?: string): Array<{
    daemonSessionId: string; turnId: string; partnerId: string; conversationId: string; threadId: string | null;
    status: 'running'; textBuffer: string; thinkingBuffer: string;
    toolCalls: Record<string, import('@multiagent/agent-bridge/contracts').NormalizedToolCall>;
    toolCallOrder: string[]; segments?: TurnTrajectorySegment[]; startedAt: string; updatedAt: string;
  }>;
  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string }): Promise<PermissionTicketRecord>;
  createTaskHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord>;
  listTaskHandoffs(conversationId: string): TaskHandoffRecord[];
  listRoutines(): RoutineRecord[];
  createRoutine(input: CreateRoutineInput): RoutineRecord;
  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord;
  deleteRoutine(routineId: string): boolean;
  triggerRoutineNow(routineId: string): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }>;
  scanImports(): ImportCandidateSummary[];
  executeImport(input: ExecuteImportInput): Promise<ExecuteImportResult>;
  subscribeStream(listener: (envelope: DaemonStreamEnvelope) => void, options?: { afterSeq?: number; conversationId?: string }): () => void;
  close(options?: DaemonStopOptions): Promise<void>;
}
