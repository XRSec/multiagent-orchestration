/**
 * Purpose: Pure Phase 4 resolvers for historical message trajectories, launch badges, and broker health.
 * Context: Schema-resilient helpers tolerating partial or evolving Phase 4A daemon metadata payloads (>500L trajectory types & normalizers).
 * Exports/Usage: Re-exported from './index.ts'; import types and pure resolvers from './trajectory.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type {
  ChatMessageRecord,
  ConversationRecord,
  DaemonHealthSnapshot,
  HarnessId,
  NormalizedToolCall,
  RegisteredPartnerRecord,
} from './index.ts';

export interface SubagentChildToolCall {
  toolCallId: string;
  canonicalName: string;
  kind: 'mcp' | 'native';
  serverName?: string;
  toolName: string;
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

const VALID_TOOL_STATUSES = new Set<NormalizedToolCall['status']>([
  'pending',
  'running',
  'completed',
  'failed',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickNonEmptyString(rec: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  const direct = asRecord(raw);
  if (direct) return direct;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return asRecord(parsed) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeToolKindAndServer(
  rec: Record<string, unknown>,
  canonicalName: string,
): { kind: NormalizedToolCall['kind']; serverName: string | null } {
  const colonMcpParts = canonicalName.startsWith('mcp:') ? canonicalName.slice(4).split(':') : null;
  const kind: NormalizedToolCall['kind'] =
    rec.kind === 'mcp' || canonicalName.startsWith('mcp__') || colonMcpParts !== null ? 'mcp' : 'native';
  const serverName =
    pickNonEmptyString(rec, ['serverName', 'server']) ??
    (colonMcpParts && colonMcpParts.length >= 2 && colonMcpParts[0] ? colonMcpParts[0] : null);
  return { kind, serverName };
}

const MAX_SUBAGENT_DEPTH = 8;

function normalizeSubagentChildToolCall(
  raw: unknown,
  index: number,
  depth = 0,
): SubagentChildToolCall | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const toolName = pickNonEmptyString(rec, ['toolName', 'name', 'tool']) ?? '';
  const canonicalName = pickNonEmptyString(rec, ['canonicalName', 'canonical']) ?? toolName;
  if (!toolName && !canonicalName) return null;

  const toolCallId = pickNonEmptyString(rec, ['toolCallId', 'id', 'callId']) ?? `tc-sub-${index}`;
  const { kind, serverName } = normalizeToolKindAndServer(rec, canonicalName);
  const args = parseToolArgs(rec.arguments ?? rec.args ?? rec.input);
  const rawStatus = typeof rec.status === 'string' ? (rec.status as SubagentChildToolCall['status']) : 'completed';
  const status = VALID_TOOL_STATUSES.has(rawStatus) ? rawStatus : 'completed';
  const rawOutput = rec.output !== undefined ? rec.output : rec.result;
  const output =
    rawOutput === undefined || rawOutput === null
      ? undefined
      : typeof rawOutput === 'string'
        ? rawOutput
        : JSON.stringify(rawOutput);
  const subagent = depth < MAX_SUBAGENT_DEPTH ? normalizeSubagentTrajectory(rec.subagent, depth + 1) : undefined;

  return {
    toolCallId,
    canonicalName: canonicalName || toolName,
    kind,
    ...(serverName ? { serverName } : {}),
    toolName: toolName || canonicalName,
    arguments: args,
    status,
    ...(output !== undefined ? { output } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

function pickSubagentStrings(sub: Record<string, unknown>): Partial<SubagentTrajectory> {
  const agentId = pickNonEmptyString(sub, ['agentId', 'id']);
  const subagentType = pickNonEmptyString(sub, ['subagentType', 'subagent_type', 'role', 'type']);
  const description = pickNonEmptyString(sub, ['description', 'objective', 'prompt']);
  const prompt = pickNonEmptyString(sub, ['prompt']);
  const parentToolCallId = pickNonEmptyString(sub, ['parentToolCallId']);
  const harness = pickNonEmptyString(sub, ['harness']);
  const model = pickNonEmptyString(sub, ['model']);
  const startedAt = pickNonEmptyString(sub, ['startedAt']);
  const completedAt = pickNonEmptyString(sub, ['completedAt']);
  return {
    ...(agentId ? { agentId } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
}

function normalizeSubagentTrajectory(raw: unknown, depth = 0): SubagentTrajectory | undefined {
  if (depth > MAX_SUBAGENT_DEPTH) return undefined;
  const sub = asRecord(raw);
  if (!sub) return undefined;
  const rawStatus = typeof sub.status === 'string' ? (sub.status as SubagentTrajectory['status']) : undefined;
  const status = rawStatus && VALID_TOOL_STATUSES.has(rawStatus) ? rawStatus : undefined;
  const durationMs =
    typeof sub.durationMs === 'number' && Number.isFinite(sub.durationMs) && sub.durationMs >= 0
      ? sub.durationMs
      : undefined;
  const subDepth =
    typeof sub.depth === 'number' && Number.isInteger(sub.depth) && sub.depth >= 0 ? sub.depth : undefined;
  const thinking = typeof sub.thinking === 'string' && sub.thinking.trim().length > 0 ? sub.thinking : undefined;
  const textBuffer = typeof sub.textBuffer === 'string' && sub.textBuffer.length > 0 ? sub.textBuffer : undefined;
  const finalOutput =
    typeof sub.finalOutput === 'string' && sub.finalOutput.trim().length > 0 ? sub.finalOutput : undefined;
  const toolCalls = Array.isArray(sub.toolCalls)
    ? sub.toolCalls
        .map((item, idx) => normalizeSubagentChildToolCall(item, idx, depth))
        .filter((item): item is SubagentChildToolCall => item !== null)
    : undefined;
  return {
    ...pickSubagentStrings(sub),
    ...(status ? { status } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(subDepth !== undefined ? { depth: subDepth } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(textBuffer !== undefined ? { textBuffer } : {}),
    ...(finalOutput !== undefined ? { finalOutput } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  };
}

export function normalizeHistoricalToolCall(raw: unknown, index: number): HistoricalToolCall | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const toolName = pickNonEmptyString(rec, ['toolName', 'name', 'tool']) ?? '';
  const canonicalName = pickNonEmptyString(rec, ['canonicalName', 'canonical']) ?? toolName;
  if (!toolName && !canonicalName) return null;

  const toolCallId = pickNonEmptyString(rec, ['toolCallId', 'id', 'callId']) ?? `tc-hist-${index}`;
  const { kind, serverName } = normalizeToolKindAndServer(rec, canonicalName);
  const args = parseToolArgs(rec.arguments ?? rec.args ?? rec.input);
  const rawStatus = typeof rec.status === 'string' ? (rec.status as NormalizedToolCall['status']) : 'completed';
  const normalizedStatus = rawStatus === 'pending' ? 'completed' : rawStatus;
  const status = VALID_TOOL_STATUSES.has(normalizedStatus) ? normalizedStatus : 'completed';
  const output = rec.output !== undefined ? rec.output : rec.result;
  const subagent = normalizeSubagentTrajectory(rec.subagent);

  return {
    toolCallId,
    canonicalName: canonicalName || toolName,
    kind,
    ...(serverName ? { serverName } : {}),
    toolName: toolName || canonicalName,
    arguments: args,
    status,
    ...(output !== undefined ? { output } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

function resolvePositiveDuration(
  traj: Record<string, unknown> | null,
  meta: Record<string, unknown>,
  startedAt?: string,
  completedAt?: string,
): number | undefined {
  const candidates = [traj?.durationMs, traj?.thinkingDurationMs, meta.durationMs, meta.thinkingDurationMs];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  if (startedAt && completedAt) {
    const startMs = Date.parse(startedAt);
    const endMs = Date.parse(completedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) return endMs - startMs;
  }
  return undefined;
}

function resolveNonNegativeInt(primary: unknown, fallback: unknown): number | undefined {
  const raw = primary ?? fallback;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
}

function readRawToolList(traj: Record<string, unknown> | null, meta: Record<string, unknown>): unknown[] {
  if (Array.isArray(traj?.toolCalls)) return traj.toolCalls;
  if (Array.isArray(meta.toolCalls)) return meta.toolCalls;
  if (Array.isArray(traj?.steps)) return traj.steps;
  return Array.isArray(meta.steps) ? meta.steps : [];
}

export function extractHistoricalTrajectory(message: ChatMessageRecord): HistoricalTrajectoryData | null {
  const meta = asRecord(message.meta);
  if (!meta) return null;
  const traj = asRecord(meta.trajectory);

  const thinkingRaw =
    (typeof traj?.thinking === 'string' ? traj.thinking : undefined) ??
    (typeof meta.thinking === 'string' ? meta.thinking : undefined) ??
    (typeof traj?.reasoning === 'string' ? traj.reasoning : undefined) ??
    '';

  const toolCalls = readRawToolList(traj, meta)
    .map((item, idx) => normalizeHistoricalToolCall(item, idx))
    .filter((item): item is NormalizedToolCall => item !== null);
  if (thinkingRaw.trim().length === 0 && toolCalls.length === 0) return null;

  const startedAt = pickNonEmptyString(traj, ['startedAt']) ?? pickNonEmptyString(meta, ['startedAt']) ?? undefined;
  const completedAt = pickNonEmptyString(traj, ['completedAt']) ?? pickNonEmptyString(meta, ['completedAt']) ?? undefined;
  const durationMs = resolvePositiveDuration(traj, meta, startedAt, completedAt);
  const stepCount = resolveNonNegativeInt(traj?.stepCount, meta.stepCount);
  const model = pickNonEmptyString(traj, ['model']) ?? pickNonEmptyString(meta, ['model']);
  const agentSlug =
    pickNonEmptyString(traj, ['agentSlug', 'agentName', 'detectedAgent']) ??
    pickNonEmptyString(meta, ['agentSlug', 'agentName', 'detectedAgent']);

  return {
    thinking: thinkingRaw,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(stepCount !== undefined ? { stepCount } : {}),
    toolCalls,
    ...(model !== null ? { model } : {}),
    ...(agentSlug !== null ? { agentSlug } : {}),
  };
}

function formatImportSourceLabel(rawSource: string | null): string | null {
  if (!rawSource) return null;
  const key = rawSource.trim().toLowerCase();
  if (
    key === 'antigravity' ||
    key === 'antigravity-desktop' ||
    key === 'antigravity-cli' ||
    key === 'agy' ||
    key === 'agy-cli'
  ) {
    return 'Antigravity';
  }
  if (key === 'claude-code' || key === 'claude') return 'Claude Code';
  return rawSource.trim();
}

function extractMessageImportHints(rootMessages?: readonly ChatMessageRecord[]): {
  source: string | null;
  externalId: string | null;
  model: string | null;
  agentSlug: string | null;
} {
  if (!rootMessages || rootMessages.length === 0) {
    return { source: null, externalId: null, model: null, agentSlug: null };
  }
  let source: string | null = null;
  let externalId: string | null = null;
  let model: string | null = null;
  let agentSlug: string | null = null;

  for (let i = rootMessages.length - 1; i >= 0; i -= 1) {
    const meta = asRecord(rootMessages[i]?.meta);
    if (!meta) continue;
    const importedFrom = asRecord(meta.importedFrom);
    const traj = asRecord(meta.trajectory);
    source ??= pickNonEmptyString(importedFrom, ['source']) ?? pickNonEmptyString(meta, ['importSource']);
    externalId ??= pickNonEmptyString(importedFrom, ['externalId']) ?? pickNonEmptyString(meta, ['externalId']);
    model ??= pickNonEmptyString(traj, ['model']) ?? pickNonEmptyString(meta, ['model']);
    agentSlug ??=
      pickNonEmptyString(traj, ['agentSlug', 'agentName']) ??
      pickNonEmptyString(meta, ['agentSlug', 'detectedAgent']);
    if (source && externalId && model && agentSlug) break;
  }
  return { source, externalId, model, agentSlug };
}

function resolveAgentBadgeLabel(
  harness: HarnessId,
  partnerId: string,
  partner: RegisteredPartnerRecord | undefined,
  convMeta: Record<string, unknown> | null,
  msgAgentSlug: string | null,
): { agentFlagLabel: string; isCustomAgent: boolean } {
  const metaUseDefault = typeof convMeta?.useDefaultAgent === 'boolean' ? convMeta.useDefaultAgent : undefined;
  const isDefaultId = !partnerId || partnerId === 'default-agy' || partnerId === 'default-claude' || partnerId === 'default';
  const useDefault = metaUseDefault ?? partner?.useDefaultAgent ?? isDefaultId;
  const slug =
    partner?.agentSlug?.trim() ||
    pickNonEmptyString(convMeta, ['detectedAgent', 'agentSlug']) ||
    msgAgentSlug ||
    (isDefaultId ? '' : partnerId);

  if (harness === 'claude-code') {
    return { agentFlagLabel: 'Claude Code', isCustomAgent: Boolean(!useDefault && slug) };
  }
  if (useDefault || !slug) {
    return { agentFlagLabel: 'Default Agent', isCustomAgent: false };
  }
  return { agentFlagLabel: `--agent ${slug}`, isCustomAgent: true };
}

function resolveConvSourceAndHarness(
  conv: ConversationRecord,
  convMeta: Record<string, unknown>,
  importedFrom: Record<string, unknown> | null,
  msgSource: string | null,
  partners: readonly RegisteredPartnerRecord[],
) {
  const primaryMember = conv.members.find((m) => m.role === 'lead') ?? conv.members[0];
  const partnerId = primaryMember?.partnerId ?? '';
  const partner = partners.find((p) => p.partnerId === partnerId);
  const rawSource =
    pickNonEmptyString(importedFrom, ['source']) ??
    pickNonEmptyString(convMeta, ['importSource', 'source']) ??
    msgSource;
  const harness: HarnessId =
    conv.runtimeConfig?.harness ??
    primaryMember?.harness ??
    partner?.defaultHarness ??
    (rawSource === 'claude-code' || partnerId === 'default-claude' ? 'claude-code' : 'agy');
  return { partnerId, partner, rawSource, harness };
}

export function resolveConversationLaunchInfo(
  conv: ConversationRecord,
  partners: readonly RegisteredPartnerRecord[],
  rootMessages?: readonly ChatMessageRecord[],
): ConversationLaunchBadgeInfo {
  const convAny = conv as unknown as Record<string, unknown>;
  const convMeta = asRecord(conv.meta) ?? convAny;
  const importedFrom = asRecord(convMeta.importedFrom);
  const msgHints = extractMessageImportHints(rootMessages);
  const { partnerId, partner, rawSource, harness } = resolveConvSourceAndHarness(
    conv,
    convMeta,
    importedFrom,
    msgHints.source,
    partners,
  );
  const { agentFlagLabel, isCustomAgent } = resolveAgentBadgeLabel(harness, partnerId, partner, convMeta, msgHints.agentSlug);
  const tierFallback = partner?.modelTier && partner.modelTier !== 'inherit' ? partner.modelTier : null;

  return {
    harness,
    agentFlagLabel,
    isCustomAgent,
    modelLabel: pickNonEmptyString(convMeta, ['model']) ?? msgHints.model ?? partner?.model ?? tierFallback ?? null,
    importSourceLabel: formatImportSourceLabel(rawSource),
    externalId: pickNonEmptyString(importedFrom, ['externalId']) ?? pickNonEmptyString(convMeta, ['externalId']) ?? msgHints.externalId,
    pendingImportHandoff: Boolean(convMeta.pendingImportHandoff === true || convAny.pendingImportHandoff === true),
  };
}

export function resolveBrokerHealth(health: DaemonHealthSnapshot | null): ResolvedBrokerHealth {
  if (!health) {
    return {
      available: false,
      healthy: false,
      status: 'offline',
      label: 'Daemon 已离线',
      url: null,
      connectedPeers: 0,
      error: null,
    };
  }
  const broker = asRecord(health.broker) as BrokerHealthSnapshot | null;
  const rawStatus = (broker?.status ?? health.brokerStatus ?? '').trim().toLowerCase();
  const url = broker?.url ?? health.brokerUrl ?? null;
  const error = broker?.error ?? health.brokerError ?? null;
  const connectedPeers =
    typeof broker?.connectedPeers === 'number' && Number.isFinite(broker.connectedPeers)
      ? broker.connectedPeers
      : 0;

  if (!broker && !rawStatus && health.brokerHealthy === undefined) {
    return {
      available: false,
      healthy: true,
      status: 'unknown',
      label: '本地内置总线运行中',
      url: null,
      connectedPeers: 0,
      error: null,
    };
  }
  if (broker?.enabled === false || rawStatus === 'disabled') {
    return { available: false, healthy: true, status: 'disabled', label: 'Broker 已禁用', url, connectedPeers, error };
  }
  const healthy =
    broker?.healthy ?? health.brokerHealthy ?? (rawStatus === 'healthy' || rawStatus === 'ok' || rawStatus === 'connected');
  const status: ResolvedBrokerHealth['status'] = healthy
    ? 'healthy'
    : rawStatus === 'degraded'
      ? 'degraded'
      : 'offline';
  const label =
    status === 'healthy'
      ? 'Broker 已连接'
      : status === 'degraded'
        ? 'Broker 降级'
        : error || 'Broker 不可达';
  return { available: true, healthy, status, label, url, connectedPeers, error };
}
