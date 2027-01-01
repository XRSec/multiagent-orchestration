/**
 * Purpose: Phase 4 trajectory, launch badge, and broker health type contracts with re-exported normalizers.
 * Context: Split from monolithic 561L module; pure normalizer/resolver functions live in ./trajectoryNormalizers.ts.
 * Exports/Usage: Re-exported from './index.ts'; import types and pure resolvers from './trajectory.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type { ChatMessageRecord, HarnessId, NormalizedToolCall } from './index.ts';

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
  harness?: HarnessId | string;
  depth?: number;
  prompt?: string;
  textBuffer?: string;
}

export interface SubagentPaneEntry {
  readonly paneId: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId?: string;
  readonly turnId?: string;
  readonly rootToolCallId: string;
  readonly pathToolCallIds: readonly string[];
  readonly depth: number;
  readonly roleLabel: string;
  readonly modelLabel?: string | null;
  readonly managedRunId?: string;
  readonly harness?: HarnessId;
}

export interface MessagePageResult {
  messages: ChatMessageRecord[];
  hasMore: boolean;
  oldestRowId: number | null;
  newestRowId: number | null;
}

export interface SessionTrajectoryTurn {
  turnId?: string;
  userText?: string;
  assistantText?: string;
  thinking?: string;
  toolCalls?: NormalizedToolCall[];
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}

export interface SessionTrajectoryResponse {
  available: boolean;
  reason?: string;
  harness?: string;
  externalSessionId?: string;
  trajectory?: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  turns?: SessionTrajectoryTurn[];
}

export interface HistoricalToolCall extends NormalizedToolCall {
  subagent?: SubagentTrajectory;
}

export interface MessageTrajectoryMeta {
  readonly thinking?: string;
  readonly durationMs?: number;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly model?: string;
  readonly agentName?: string | null;
  readonly stepCount?: number;
  readonly interrupted?: boolean;
  readonly interruptReason?: string;
  readonly toolCalls: readonly HistoricalToolCall[];
}

export interface HistoricalTrajectoryData {
  thinking: string;
  durationMs?: number;
  startedAt?: string;
  completedAt?: string;
  stepCount?: number;
  toolCalls: HistoricalToolCall[];
  model?: string | null;
  agentSlug?: string | null;
}

export interface ConversationLaunchBadgeInfo {
  harness: HarnessId;
  agentFlagLabel: string;
  isCustomAgent: boolean;
  modelLabel: string | null;
  importSourceLabel: string | null;
  externalId: string | null;
  pendingImportHandoff: boolean;
}

export interface BrokerHealthSnapshot {
  enabled?: boolean;
  healthy?: boolean;
  status?: string;
  url?: string | null;
  connectedPeers?: number;
  pendingPublishes?: number;
  lastHeartbeatAt?: string | null;
  error?: string | null;
}

export interface ResolvedBrokerHealth {
  available: boolean;
  healthy: boolean;
  status: 'healthy' | 'degraded' | 'offline' | 'disabled' | 'unknown';
  label: string;
  url: string | null;
  connectedPeers: number;
  error: string | null;
}

export {
  extractHistoricalTrajectory,
  normalizeHistoricalToolCall,
  resolveBrokerHealth,
  resolveConversationLaunchInfo,
} from './trajectoryNormalizers.ts';
