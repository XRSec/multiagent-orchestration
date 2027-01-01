/**
 * Purpose: Pure Phase 4 normalizers and resolvers for historical message trajectories, launch badges, and broker health.
 * Context: Extracted from ./trajectory.ts so both type contracts and normalizers stay <= 350 lines with CC <= 10.
 * Exports/Usage: Export normalizeHistoricalToolCall, extractHistoricalTrajectory, resolveConversationLaunchInfo, resolveBrokerHealth.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true); imports types only from ./index.ts and ./trajectory.ts.
 */
import { i18n } from '../i18n/index.ts';
import type {
  ChatMessageRecord, ConversationRecord, DaemonHealthSnapshot, HarnessId, NormalizedToolCall, RegisteredPartnerRecord,
} from './index.ts';
import type {
  BrokerHealthSnapshot, ConversationLaunchBadgeInfo, HistoricalToolCall, HistoricalTrajectoryData,
  ResolvedBrokerHealth, SubagentChildToolCall, SubagentTrajectory,
} from './trajectory.ts';

const VALID_TOOL_STATUSES = new Set<NormalizedToolCall['status']>(['pending', 'running', 'completed', 'failed']);
const MAX_SUBAGENT_DEPTH = 8;
const ANTIGRAVITY_SOURCE_KEYS = new Set(['antigravity', 'antigravity-desktop', 'antigravity-cli', 'agy', 'agy-cli']);
const SUBAGENT_STRING_FIELDS: ReadonlyArray<readonly [keyof SubagentTrajectory, readonly string[]]> = [
  ['agentId', ['agentId', 'id']], ['subagentType', ['subagentType', 'subagent_type', 'role', 'type']],
  ['description', ['description', 'objective', 'prompt']], ['prompt', ['prompt']],
  ['parentToolCallId', ['parentToolCallId']], ['harness', ['harness']],
  ['model', ['model']], ['startedAt', ['startedAt']], ['completedAt', ['completedAt']],
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function pickNonEmptyString(rec: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function pickFirstString(
  primary: Record<string, unknown> | null,
  secondary: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  return pickNonEmptyString(primary, keys) ?? pickNonEmptyString(secondary, keys);
}

function pickStringProp(value: unknown, requireTrimmedNonEmpty = true): string | undefined {
  if (typeof value !== 'string') return undefined;
  const ok = requireTrimmedNonEmpty ? value.trim().length > 0 : value.length > 0;
  return ok ? value : undefined;
}

function resolveNonNegativeNumber(raw: unknown, integerOnly = false): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return integerOnly && !Number.isInteger(raw) ? undefined : raw;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  const direct = asRecord(raw);
  if (direct) return direct;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { return asRecord(JSON.parse(raw) as unknown) ?? {}; } catch { return {}; }
  }
  return {};
}

function normalizeToolKindAndServer(rec: Record<string, unknown>, canonicalName: string) {
  const colonMcpParts = canonicalName.startsWith('mcp:') ? canonicalName.slice(4).split(':') : null;
  const isMcp = rec.kind === 'mcp' || canonicalName.startsWith('mcp__') || colonMcpParts !== null;
  const colonServer = colonMcpParts && colonMcpParts.length >= 2 && colonMcpParts[0] ? colonMcpParts[0] : null;
  const serverName = pickNonEmptyString(rec, ['serverName', 'server']) ?? colonServer;
  return { kind: (isMcp ? 'mcp' : 'native') as NormalizedToolCall['kind'], serverName };
}

function normalizeToolCallCore(rec: Record<string, unknown>, fallbackId: string) {
  const rawTool = pickNonEmptyString(rec, ['toolName', 'name', 'tool']);
  const rawCanonical = pickNonEmptyString(rec, ['canonicalName', 'canonical']);
  const toolName = rawTool ?? rawCanonical;
  if (!toolName) return null;
  const canonicalName = rawCanonical ?? toolName;
  const toolCallId = pickNonEmptyString(rec, ['toolCallId', 'id', 'callId']) ?? fallbackId;
  const { kind, serverName } = normalizeToolKindAndServer(rec, canonicalName);
  const args = parseToolArgs(rec.arguments ?? rec.args ?? rec.input);
  const summary = pickNonEmptyString(rec, ['summary', 'toolSummary'])
    ?? pickNonEmptyString(args, ['toolSummary', 'description', 'Description']);
  return {
    toolCallId, canonicalName, kind, ...(serverName ? { serverName } : {}),
    toolName, ...(summary ? { summary } : {}), arguments: args,
  };
}

function resolveToolStatus(raw: unknown, mapPendingToCompleted: boolean): NormalizedToolCall['status'] {
  if (typeof raw !== 'string') return 'completed';
  const candidate = (mapPendingToCompleted && raw === 'pending' ? 'completed' : raw) as NormalizedToolCall['status'];
  return VALID_TOOL_STATUSES.has(candidate) ? candidate : 'completed';
}

function stringifyToolOutput(rawOutput: unknown): string | undefined {
  if (rawOutput === undefined || rawOutput === null) return undefined;
  if (typeof rawOutput === 'string') return rawOutput;
  if (Array.isArray(rawOutput)) return rawOutput.length === 0 ? undefined : JSON.stringify(rawOutput);
  if (typeof rawOutput === 'object' && Object.keys(rawOutput as Record<string, unknown>).length === 0) return undefined;
  return JSON.stringify(rawOutput);
}

function normalizeSubagentChildToolCall(raw: unknown, index: number, depth = 0): SubagentChildToolCall | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const core = normalizeToolCallCore(rec, `tc-sub-${index}`);
  if (!core) return null;
  const status = resolveToolStatus(rec.status, false);
  const output = stringifyToolOutput(rec.output ?? rec.result);
  const subagent = depth < MAX_SUBAGENT_DEPTH ? normalizeSubagentTrajectory(rec.subagent, depth + 1) : undefined;
  return { ...core, status, ...(output !== undefined ? { output } : {}), ...(subagent ? { subagent } : {}) };
}

function pickSubagentStrings(sub: Record<string, unknown>): Partial<SubagentTrajectory> {
  const out: Record<string, string> = {};
  for (const [field, keys] of SUBAGENT_STRING_FIELDS) {
    const val = pickNonEmptyString(sub, keys);
    if (val) out[field] = val;
  }
  return out as Partial<SubagentTrajectory>;
}

function pickDefined(entries: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function pickOptionalFields(sub: Record<string, unknown>): Partial<SubagentTrajectory> {
  const rawStatus = typeof sub.status === 'string' ? (sub.status as SubagentTrajectory['status']) : undefined;
  const status = rawStatus && VALID_TOOL_STATUSES.has(rawStatus) ? rawStatus : undefined;
  return pickDefined([
    ['status', status],
    ['durationMs', resolveNonNegativeNumber(sub.durationMs)],
    ['depth', resolveNonNegativeNumber(sub.depth, true)],
    ['thinking', pickStringProp(sub.thinking, true)],
    ['textBuffer', pickStringProp(sub.textBuffer, false)],
    ['finalOutput', pickStringProp(sub.finalOutput, true)],
  ]) as Partial<SubagentTrajectory>;
}

function normalizeSubagentTrajectory(raw: unknown, depth = 0): SubagentTrajectory | undefined {
  if (depth > MAX_SUBAGENT_DEPTH) return undefined;
  const sub = asRecord(raw);
  if (!sub) return undefined;
  const toolCalls = Array.isArray(sub.toolCalls)
    ? sub.toolCalls.map((item, idx) => normalizeSubagentChildToolCall(item, idx, depth)).filter((item): item is SubagentChildToolCall => item !== null)
    : undefined;
  return { ...pickSubagentStrings(sub), ...pickOptionalFields(sub), ...(toolCalls !== undefined ? { toolCalls } : {}) };
}

export function normalizeHistoricalToolCall(raw: unknown, index: number): HistoricalToolCall | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const core = normalizeToolCallCore(rec, `tc-hist-${index}`);
  if (!core) return null;
  const status = resolveToolStatus(rec.status, true);
  const output = rec.output !== undefined ? rec.output : rec.result;
  const subagent = normalizeSubagentTrajectory(rec.subagent);
  return { ...core, status, ...(output !== undefined ? { output } : {}), ...(subagent ? { subagent } : {}) };
}

function resolvePositiveDuration(traj: Record<string, unknown> | null, meta: Record<string, unknown>, startedAt?: string, completedAt?: string): number | undefined {
  for (const val of [traj?.durationMs, traj?.thinkingDurationMs, meta.durationMs, meta.thinkingDurationMs]) {
    const n = resolveNonNegativeNumber(val);
    if (n !== undefined) return n;
  }
  if (!startedAt || !completedAt) return undefined;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;
}

function resolveNonNegativeInt(primary: unknown, fallback: unknown): number | undefined {
  const n = resolveNonNegativeNumber(primary ?? fallback);
  return n !== undefined ? Math.floor(n) : undefined;
}

function readRawToolList(traj: Record<string, unknown> | null, meta: Record<string, unknown>): unknown[] {
  for (const list of [traj?.toolCalls, meta.toolCalls, traj?.steps, meta.steps]) {
    if (Array.isArray(list)) return list;
  }
  return [];
}

function readThinkingText(traj: Record<string, unknown> | null, meta: Record<string, unknown>): string {
  for (const candidate of [traj?.thinking, meta.thinking, traj?.reasoning]) {
    if (typeof candidate === 'string') return candidate;
  }
  return '';
}

export function extractHistoricalTrajectory(message: ChatMessageRecord): HistoricalTrajectoryData | null {
  const meta = asRecord(message.meta);
  if (!meta) return null;
  const traj = asRecord(meta.trajectory);
  const thinkingRaw = readThinkingText(traj, meta);
  const toolCalls = readRawToolList(traj, meta)
    .map((item, idx) => normalizeHistoricalToolCall(item, idx))
    .filter((item): item is NormalizedToolCall => item !== null);
  if (thinkingRaw.trim().length === 0 && toolCalls.length === 0) return null;

  const startedAt = pickFirstString(traj, meta, ['startedAt']) ?? undefined;
  const completedAt = pickFirstString(traj, meta, ['completedAt']) ?? undefined;
  return {
    thinking: thinkingRaw,
    toolCalls,
    ...pickDefined([
      ['durationMs', resolvePositiveDuration(traj, meta, startedAt, completedAt)],
      ['startedAt', startedAt],
      ['completedAt', completedAt],
      ['stepCount', resolveNonNegativeInt(traj?.stepCount, meta.stepCount)],
      ['model', pickFirstString(traj, meta, ['model'])],
      ['agentSlug', pickFirstString(traj, meta, ['agentSlug', 'agentName', 'detectedAgent'])],
    ]),
  } as HistoricalTrajectoryData;
}

function formatImportSourceLabel(rawSource: string | null): string | null {
  if (!rawSource) return null;
  const key = rawSource.trim().toLowerCase();
  if (ANTIGRAVITY_SOURCE_KEYS.has(key)) return 'Antigravity';
  if (key === 'claude-code' || key === 'claude') return 'Claude Code';
  return rawSource.trim();
}

interface MessageImportHints { source: string | null; externalId: string | null; model: string | null; agentSlug: string | null; }

function mergeHintFromMessage(hints: MessageImportHints, msg: ChatMessageRecord | undefined): void {
  const meta = asRecord(msg?.meta);
  if (!meta) return;
  const importedFrom = asRecord(meta.importedFrom);
  const traj = asRecord(meta.trajectory);
  hints.source ??= pickNonEmptyString(importedFrom, ['source']) ?? pickNonEmptyString(meta, ['importSource']);
  hints.externalId ??= pickNonEmptyString(importedFrom, ['externalId']) ?? pickNonEmptyString(meta, ['externalId']);
  hints.model ??= pickFirstString(traj, meta, ['model']);
  hints.agentSlug ??= pickNonEmptyString(traj, ['agentSlug', 'agentName']) ?? pickNonEmptyString(meta, ['agentSlug', 'detectedAgent']);
}

function extractMessageImportHints(rootMessages?: readonly ChatMessageRecord[]): MessageImportHints {
  const hints: MessageImportHints = { source: null, externalId: null, model: null, agentSlug: null };
  if (!rootMessages || rootMessages.length === 0) return hints;
  for (let i = rootMessages.length - 1; i >= 0; i -= 1) {
    mergeHintFromMessage(hints, rootMessages[i]);
    if (hints.source && hints.externalId && hints.model && hints.agentSlug) break;
  }
  return hints;
}

function resolveAgentSlug(
  partner: RegisteredPartnerRecord | undefined,
  convMeta: Record<string, unknown> | null,
  msgAgentSlug: string | null,
  fallbackId: string,
): string {
  return partner?.agentSlug?.trim() || pickNonEmptyString(convMeta, ['detectedAgent', 'agentSlug']) || msgAgentSlug || fallbackId;
}

const DEFAULT_AGENT_PARTNER_IDS = new Set(['', 'default-agy', 'default-claude', 'default']);
const HEALTHY_BROKER_STATUSES = new Set(['healthy', 'ok', 'connected']);

function resolveAgentBadgeLabel(
  harness: HarnessId, partnerId: string, partner: RegisteredPartnerRecord | undefined,
  convMeta: Record<string, unknown> | null, msgAgentSlug: string | null,
): { agentFlagLabel: string; isCustomAgent: boolean } {
  const metaUseDefault = typeof convMeta?.useDefaultAgent === 'boolean' ? convMeta.useDefaultAgent : undefined;
  const isDefaultId = DEFAULT_AGENT_PARTNER_IDS.has(partnerId);
  const useDefault = metaUseDefault ?? partner?.useDefaultAgent ?? isDefaultId;
  const slug = resolveAgentSlug(partner, convMeta, msgAgentSlug, isDefaultId ? '' : partnerId);
  if (harness === 'claude-code') return { agentFlagLabel: 'Claude Code', isCustomAgent: Boolean(!useDefault && slug) };
  if (useDefault || !slug) return { agentFlagLabel: 'Default Agent', isCustomAgent: false };
  return { agentFlagLabel: `--agent ${slug}`, isCustomAgent: true };
}

function resolveConvSourceAndHarness(
  conv: ConversationRecord, convMeta: Record<string, unknown>, importedFrom: Record<string, unknown> | null,
  msgSource: string | null, partners: readonly RegisteredPartnerRecord[],
) {
  const primaryMember = conv.members.find((m) => m.role === 'lead') ?? conv.members[0];
  const partnerId = primaryMember?.partnerId ?? '';
  const partner = partners.find((p) => p.partnerId === partnerId);
  const rawSource = pickFirstString(importedFrom, convMeta, ['importSource', 'source']) ?? msgSource;
  const inferredHarness: HarnessId = rawSource === 'claude-code' || partnerId === 'default-claude' ? 'claude-code' : 'agy';
  const harness: HarnessId = conv.runtimeConfig?.harness ?? primaryMember?.harness ?? partner?.defaultHarness ?? inferredHarness;
  return { partnerId, partner, rawSource, harness };
}

function resolvePartnerFallbackModel(partner: RegisteredPartnerRecord | undefined): string | null {
  if (!partner) return null;
  if (partner.model) return partner.model;
  return partner.modelTier && partner.modelTier !== 'inherit' ? partner.modelTier : null;
}

export function resolveConversationLaunchInfo(
  conv: ConversationRecord, partners: readonly RegisteredPartnerRecord[], rootMessages?: readonly ChatMessageRecord[],
): ConversationLaunchBadgeInfo {
  const convAny = conv as unknown as Record<string, unknown>;
  const convMeta = asRecord(conv.meta) ?? convAny;
  const importedFrom = asRecord(convMeta.importedFrom);
  const msgHints = extractMessageImportHints(rootMessages);
  const { partnerId, partner, rawSource, harness } = resolveConvSourceAndHarness(conv, convMeta, importedFrom, msgHints.source, partners);
  const { agentFlagLabel, isCustomAgent } = resolveAgentBadgeLabel(harness, partnerId, partner, convMeta, msgHints.agentSlug);
  const modelLabel = pickNonEmptyString(convMeta, ['model']) ?? msgHints.model ?? resolvePartnerFallbackModel(partner);
  const externalId = pickFirstString(importedFrom, convMeta, ['externalId']) ?? msgHints.externalId;
  return {
    harness, agentFlagLabel, isCustomAgent, modelLabel, importSourceLabel: formatImportSourceLabel(rawSource),
    externalId, pendingImportHandoff: Boolean(convMeta.pendingImportHandoff === true || convAny.pendingImportHandoff === true),
  };
}

function resolveBrokerOutcome(
  broker: BrokerHealthSnapshot | null, health: DaemonHealthSnapshot, rawStatus: string, error: string | null,
): { healthy: boolean; status: ResolvedBrokerHealth['status']; label: string } {
  const healthy = broker?.healthy ?? health.brokerHealthy ?? HEALTHY_BROKER_STATUSES.has(rawStatus);
  const status: ResolvedBrokerHealth['status'] = healthy ? 'healthy' : rawStatus === 'degraded' ? 'degraded' : 'offline';
  const label = status === 'healthy'
    ? i18n.t('workspace:brokerHealth.connected')
    : status === 'degraded'
      ? i18n.t('workspace:brokerHealth.degraded')
      : error || i18n.t('workspace:brokerHealth.unreachable');
  return { healthy, status, label };
}

function readBrokerContext(health: DaemonHealthSnapshot) {
  const broker = asRecord(health.broker) as BrokerHealthSnapshot | null;
  return {
    broker,
    rawStatus: (broker?.status ?? health.brokerStatus ?? '').trim().toLowerCase(),
    url: broker?.url ?? health.brokerUrl ?? null,
    error: broker?.error ?? health.brokerError ?? null,
    connectedPeers: resolveNonNegativeNumber(broker?.connectedPeers) ?? 0,
  };
}

export function resolveBrokerHealth(health: DaemonHealthSnapshot | null): ResolvedBrokerHealth {
  if (!health) return { available: false, healthy: false, status: 'offline', label: i18n.t('workspace:brokerHealth.daemonOffline'), url: null, connectedPeers: 0, error: null };
  const { broker, rawStatus, url, error, connectedPeers } = readBrokerContext(health);
  if (!broker && !rawStatus && health.brokerHealthy === undefined) {
    return { available: false, healthy: true, status: 'unknown', label: i18n.t('workspace:brokerHealth.localBusActive'), url: null, connectedPeers: 0, error: null };
  }
  if (broker?.enabled === false || rawStatus === 'disabled') {
    return { available: false, healthy: true, status: 'disabled', label: i18n.t('workspace:brokerHealth.disabled'), url, connectedPeers, error };
  }
  return { available: true, ...resolveBrokerOutcome(broker, health, rawStatus, error), url, connectedPeers, error };
}
