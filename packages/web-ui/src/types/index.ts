/**
 * Purpose: Frozen Web UI domain contracts mirroring @multiagent/daemon-server and @multiagent/agent-bridge.
 * Context: Zero-runtime-dependency TypeScript contracts compatible with browser Vite builds and Node >= 22.18 type stripping.
 * Exports/Usage: Import all daemon DTOs, Phase 4 import/trajectory contracts, SSE envelopes, and toScopeKey from './types/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type {
  BrokerHealthSnapshot as BaseBrokerHealthSnapshot,
  SubagentPaneEntry as BaseSubagentPaneEntry,
  SubagentTrajectory,
} from './trajectory.ts';
import type {
  AgyAuthErrorDiagnostics, AgyModelFallbackNotice, AgyReauthKind, ConversationAgentMode,
  ConversationRuntimeConfig, EffortLevel, PermissionMode,
} from './engines.ts';
import type { PartnerSourceOrigin, PassiveModelsConfig } from './settings.ts';
import type { BlackboardDigestRecord, ConversationMeta, PartnerSkillGrant } from './phase7.ts';
import type { ManagedHarnessRunRecord } from './managedHarness.ts';
import type { MessagesRewoundStreamPayload, QueueUpdatedStreamPayload } from './historyActions.ts';
import type { WorkflowUpdatedStreamPayload } from './workflow.ts';
import type { GroupWakeUpdatedPayload, TurnTrajectorySegment } from './t46.ts';
import type { NotificationStreamPayload } from './notifications.ts';
import type { AvatarHue } from './media.ts';

export * from './imports.ts';
export type {
  ConversationLaunchBadgeInfo, HistoricalToolCall, HistoricalTrajectoryData,
  MessagePageResult, MessageTrajectoryMeta, ResolvedBrokerHealth, SessionTrajectoryResponse,
  SessionTrajectoryTurn, SubagentChildToolCall, SubagentTrajectory,
} from './trajectory.ts';
export {
  extractHistoricalTrajectory, normalizeHistoricalToolCall, resolveBrokerHealth, resolveConversationLaunchInfo,
} from './trajectory.ts';
export * from './engines.ts';
export * from './agyAccounts.ts';
export * from './agyApiProviders.ts';
export * from './settings.ts';
export * from './usage.ts';
export * from './phase7.ts';
export * from './managedHarness.ts';
export * from './historyActions.ts';
export * from './expertRuntime.ts';
export * from './bundledPartners.ts';
export * from './bundledGroups.ts';
export * from './btw.ts';
export * from './routines.ts';
export * from './workflow.ts';
export * from './t46.ts';
export * from './plugins.ts';
export * from './notifications.ts';
export * from './media.ts';

export const HARNESS_IDS = ['agy', 'claude-code'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const MODEL_TIERS = ['flash_lite', 'flash', 'pro', 'inherit'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const CONVERSATION_KINDS = ['dm', 'group'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export const GROUP_REPLY_MODES = ['lead', 'mentioned', 'all'] as const;
export type GroupReplyMode = (typeof GROUP_REPLY_MODES)[number];

export const MEMBER_ROLES = ['lead', 'specialist'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const SENDER_KINDS = ['user', 'partner', 'system'] as const;
export type SenderKind = (typeof SENDER_KINDS)[number];

export const MESSAGE_DELIVERY_MODES = ['queue', 'steer'] as const;
export type MessageDeliveryMode = (typeof MESSAGE_DELIVERY_MODES)[number];

export const TASK_HANDOFF_STATUSES = ['queued', 'running', 'steered', 'completed', 'failed', 'cancelled'] as const;
export type TaskHandoffStatus = (typeof TASK_HANDOFF_STATUSES)[number];

export type SteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

export type WakeKind = 'resumed' | 'already-active' | 'queued' | 'steered';

export interface DelegationReceipt {
  recipientId: string;
  wakeKind: WakeKind;
  queuedMessageId?: string;
  steerFallbackReason?: SteerFallbackReason;
  queueDepth: number;
  otherQueuedPreviews: string[];
}

export interface RegisteredPartnerRecord {
  partnerId: string;
  name: string;
  description: string;
  defaultHarness: HarnessId;
  modelTier: ModelTier;
  allowedTools: string[];
  skills: string[];
  mcpServers: string[];
  runtimeEpochSha256: string;
  updatedAt: string;
  soulMarkdown?: string;
  useDefaultAgent?: boolean;
  agentSlug?: string | null;
  model?: string | null;
  builtIn?: boolean;
  readOnly?: boolean;
  sourceOrigin?: PartnerSourceOrigin;
  mainAgent?: boolean;
  subagent?: boolean;
  defaultModel?: string | null;
  defaultEffort?: EffortLevel | null;
  ultracode?: boolean;
  fallbackModels?: string[];
  defaultPermissionMode?: PermissionMode;
  passiveModels?: PassiveModelsConfig | null;
  skillGrants?: Readonly<Record<string, PartnerSkillGrant>>;
  delegatesTo?: readonly string[];
  readonly mbotControlEnabled?: boolean;
  readonly guideOnly?: boolean;
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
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
  members: ConversationMemberRecord[];
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  trashedAt?: string | null;
  meta?: ConversationMeta;
  runtimeConfig?: ConversationRuntimeConfig | null;
  agentMode?: ConversationAgentMode;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  ultracode?: boolean;
  permissionMode?: PermissionMode | null;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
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
  questions?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }>; multiSelect?: boolean }>;
  status: 'pending' | 'selected' | 'cancelled';
  selectedOptionId?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface DeleteConversationResult {
  readonly deletedId: string;
  readonly mode?: 'trashed' | 'permanent';
  readonly conversation?: ConversationRecord;
}
export interface ConversationDetailRecord extends ConversationRecord {
  pendingPermissions: PermissionTicketRecord[];
  activeTurns?: ActivePartnerTurn[];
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
  meta?: ConversationMeta;
  createdAt: string;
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

export interface NormalizedToolCall {
  toolCallId: string;
  canonicalName: string;
  kind: 'mcp' | 'native';
  serverName?: string;
  toolName: string;
  arguments: Record<string, unknown>;
  status: 'pending' | 'running' | 'completed' | 'failed';
  output?: unknown;
  subagent?: SubagentTrajectory;
}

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
    | { kind: 'text_delta'; delta: string }
    | { kind: 'thinking_delta'; delta: string }
    | { kind: 'tool_call'; call: NormalizedToolCall }
    | { kind: 'tool_call_update'; call: NormalizedToolCall }
    | {
        kind: 'steer_applied';
        text: string;
        outcome: 'injected' | 'fallback_queued';
        reason?: SteerFallbackReason;
      }
    | {
        kind: 'permission_requested';
        requestId: string;
        toolName: string;
        summary: string;
        options: PermissionOption[];
      }
    | {
        kind: 'permission_resolved';
        requestId: string;
        outcome: 'selected' | 'cancelled';
        optionId?: string;
      }
    | {
        kind: 'turn_completed';
        stopReason: string;
        acpMessageId?: string;
        modelFallbackNotice?: AgyModelFallbackNotice;
      }
    | {
        kind: 'turn_error';
        code: string;
        message: string;
        reauthRequired?: boolean;
        reauthKind?: AgyReauthKind;
        authDiagnostics?: AgyAuthErrorDiagnostics;
      }
  );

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
  | QueueUpdatedStreamPayload
  | MessagesRewoundStreamPayload
  | WorkflowUpdatedStreamPayload
  | GroupWakeUpdatedPayload
  | NotificationStreamPayload;

export interface DaemonStreamEnvelope {
  seq: number;
  conversationId?: string;
  threadId?: string | null;
  timestamp: string;
  isReplay?: boolean;
  payload: DaemonStreamPayload;
}

export interface PendingPermissionsEventPayload {
  tickets: PermissionTicketRecord[];
}

export interface MessageDispatchResult {
  partnerId: string;
  action: 'woken' | 'queued' | 'steered' | 'skipped';
  receipt?: DelegationReceipt;
  reason?: string;
}

export interface BrokerHealthSnapshot extends BaseBrokerHealthSnapshot {
  pid?: number | null;
  activeSessions?: number;
  startedAt?: string | null;
}

export interface DaemonHealthSnapshot {
  ok: true;
  keepDaemonAlive: boolean;
  daemonPid?: number;
  activeSessions: number;
  latestSeq: number;
  partnerCount: number;
  version?: string;
  stateDir?: string;
  logPath?: string;
  listenPort?: number;
  bindHost?: string;
  broker?: BrokerHealthSnapshot | null;
  brokerHealthy?: boolean;
  brokerStatus?: string;
  brokerUrl?: string | null;
  brokerError?: string | null;
}

export interface CreateConversationMemberInput {
  partnerId: string;
  harness?: HarnessId;
  role?: MemberRole;
}

export interface CreateConversationInput {
  id?: string;
  kind: ConversationKind;
  title: string;
  replyMode?: GroupReplyMode;
  cwd: string;
  keepAlive?: boolean;
  dedicatedPartnerId?: string | null;
  members: CreateConversationMemberInput[];
  partnerIds?: string[];
  defaultHarness?: HarnessId;
  harness?: HarnessId;
  agentMode?: ConversationAgentMode;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  ultracode?: boolean;
  permissionMode?: PermissionMode | null;
  meta?: Record<string, unknown>;
}

export interface CreateThreadInput {
  id?: string;
  conversationId: string;
  threadRootId: string;
  title: string;
}

export const IMAGE_ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageAttachmentMimeType = (typeof IMAGE_ATTACHMENT_MIME_TYPES)[number];

export interface ImageAttachment {
  id: string;
  name?: string;
  mimeType: ImageAttachmentMimeType;
  dataBase64: string;
}

export interface PostConversationMessageInput {
  conversationId: string;
  threadId?: string | null;
  content: string;
  clientMsgId?: string;
  senderId?: string;
  mentions?: string[];
  requestedSkills?: string[];
  deliveryMode?: MessageDeliveryMode;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  ultracode?: boolean;
  harness?: HarnessId;
  attachments?: readonly ImageAttachment[];
}

export interface CreateTaskHandoffInput {
  conversationId: string;
  threadId?: string | null;
  fromPartnerId: string;
  toPartnerId: string;
  objective: string;
  deliveryMode?: MessageDeliveryMode;
}

export interface PermissionRespondInput { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string; }

export interface SteerSessionResult {
  outcome: 'injected' | 'fallback_queued';
  reason?: SteerFallbackReason;
}

// Web Workbench UI State Types
export type WorkbenchNavTab = 'chat' | 'partners' | 'routines' | 'settings';
export type ThemeMode = 'light' | 'dark';
export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';
export type ScopeKey = string;

export function toScopeKey(conversationId: string, threadId?: string | null): ScopeKey {
  return `${conversationId}::${threadId ?? 'root'}`;
}

export interface ActivePartnerTurn {
  daemonSessionId: string;
  turnId: string;
  partnerId: string;
  conversationId: string;
  threadId: string | null;
  status: 'running' | 'completed' | 'error';
  textBuffer: string;
  thinkingBuffer: string;
  toolCalls: Record<string, NormalizedToolCall>;
  toolCallOrder: string[];
  segments?: TurnTrajectorySegment[];
  errorMessage?: string;
  stopReason?: string;
  startedAt: string;
  updatedAt: string;
}

export interface ReplyQuoteTarget {
  messageId: string;
  senderKind: SenderKind;
  senderId: string;
  excerpt: string;
}

export interface MessageProcessSummary {
  filesRead: number;
  commandsRun: number;
  failedTools: number;
  toolCount: number;
  durationMs: number;
  label: string;
}

export interface MessageTrajectoryRef {
  harness: HarnessId | string;
  externalSessionId: string;
  turnId?: string;
  epochNo?: number;
  cwd?: string;
  agyAccountId?: string;
}

export type SubagentPaneKind = 'subagent' | 'managed' | 'companion';
export interface SubagentPaneEntry extends BaseSubagentPaneEntry {
  readonly kind?: SubagentPaneKind;
  readonly toolCallId?: string;
}
export interface ConversationCompanionSessionInfo {
  readonly daemonSessionId: string | null; readonly externalSessionId: string | null; readonly harness: HarnessId | null;
  readonly model: string | null; readonly cumulativeTokens: number; readonly tokenWatermark: number; readonly updatedAt: string | null;
}
export interface ConversationCompanionEntry {
  readonly entrySeq: number; readonly actorId: string; readonly summary: string; readonly fact: string | null;
  readonly inferredIntent: string | null; readonly touchedFiles: readonly string[]; readonly rawBytes: number; readonly createdAt: string;
}
export interface ConversationCompanionSnapshot {
  readonly conversationId: string; readonly active: boolean; readonly session: ConversationCompanionSessionInfo;
  readonly entries: readonly ConversationCompanionEntry[]; readonly activeDigests: readonly BlackboardDigestRecord[];
}
