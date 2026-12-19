/**
 * Purpose: L0 pre-turn perception gate, intent distiller, outbound prompt assembler, and post-turn E-<seq> recorder.
 * Context: Provides <1ms bypass routing, <=90-token perceived intent, KV-preserving delta vs snapshot assembly, and cumulative token tracking.
 * Exports/Usage: Export shouldBypassL0Perception, distillPreTurnIntent, assembleBlackboardOutboundPrompt, computeContextTokensFromUsage, buildToolFootprintDigest, recordPostTurnEntry.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ./group-blackboard-store.ts.
 */
import type { TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import { buildAffairsPromptBlock } from './affair-handoff-helper.ts';
import {
  extractPartnerMentions,
  resolveEffectivePostMessageMentions,
  stripCodeFromMarkdown,
} from '../orchestrator/mention-parser.ts';
import { filterDigestPatchesForActorIsolation, formatPerceivedIntentForActor, type MessageActorAttribution } from './actor-isolation-guard.ts';
import type { CompanionBriefResult } from './companion-distiller.ts';
import type { GroupBlackboardStore } from './group-blackboard-store.ts';
import type {
  BlackboardDigestRecord, BlackboardEntryPayload, BlackboardEntryRecord, DigestPatch,
  GroupAffairsSnapshot, GroupWorkflowSnapshot,
} from './types.ts';

export const MAX_PERCEIVED_INTENT_TOKENS = 90;
export const DEFAULT_HOT_LEASE_TTL_MS = 10 * 60 * 1000;

export interface BypassGateInput {
  readonly text: string;
  readonly knownPartnerIds?: readonly string[];
  readonly mentions?: readonly string[];
}

export interface BypassGateResult {
  readonly bypass: boolean;
  readonly reason?: 'slash_command' | 'explicit_mention_confirmation' | 'error_stack_trace';
}

export interface PerceptionPartnerInfo {
  readonly partnerId: string;
  readonly name: string;
  readonly description?: string;
  readonly role?: 'lead' | 'specialist';
  readonly delegatesTo?: readonly string[];
}

export interface L0PerceptionContext {
  readonly userText: string;
  readonly globalDigests: readonly BlackboardDigestRecord[];
  readonly workspaceDigests?: readonly BlackboardDigestRecord[];
  readonly groupDigests: readonly BlackboardDigestRecord[];
  readonly recentEntries: readonly BlackboardEntryRecord[];
  readonly workspaceTouchpoints: readonly string[];
  readonly partners: readonly PerceptionPartnerInfo[];
  readonly explicitMentions?: readonly string[];
  readonly actor?: MessageActorAttribution;
}

export interface L0DistillerOutput {
  readonly targetPartnerIds: readonly string[];
  readonly immediatePatches: readonly DigestPatch[];
  readonly perceivedIntent: string;
}

export type L0DistillerFn = (ctx: L0PerceptionContext) => L0DistillerOutput | Promise<L0DistillerOutput>;

export interface DistillPreTurnInput {
  readonly conversationId: string; readonly threadId?: string | null;
  readonly userText: string;
  readonly store: GroupBlackboardStore;
  readonly partners: readonly PerceptionPartnerInfo[];
  readonly workspaceTouchpoints?: readonly string[];
  readonly explicitMentions?: readonly string[];
  readonly applyPatches?: boolean;
  readonly distiller?: L0DistillerFn;
  readonly actor?: MessageActorAttribution;
}

export interface PreTurnPerceptionResult {
  readonly bypassed: boolean;
  readonly bypassReason?: BypassGateResult['reason'];
  readonly targetPartnerIds: readonly string[];
  readonly immediatePatches: readonly DigestPatch[];
  readonly perceivedIntent: string;
}

export interface AssembleOutboundPromptInput {
  readonly userText: string;
  readonly conversationId: string; readonly threadId?: string | null;
  readonly partnerId: string;
  readonly store: GroupBlackboardStore;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly handoffPrompt?: string;
  readonly hasActiveEngineSession?: boolean;
  readonly forceFresh?: boolean;
  readonly nowMs?: number;
  readonly hotLeaseTtlMs?: number;
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly workflow?: GroupWorkflowSnapshot | null;
  readonly sinceMs?: number;
  readonly rosterBlock?: string;
  readonly resolveRosterBlock?: (mode: 'delta' | 'snapshot') => string | undefined;
}

export interface AssembleOutboundPromptResult {
  readonly prompt: string;
  readonly mode: 'delta' | 'snapshot';
  readonly leaseEpoch: number;
  readonly includedEntryCount: number;
}

const SLASH_CMD_RE = /^\/[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/;
const CONFIRMATION_TOKEN_RE = /^(ok|okay|yes|yep|sure|go|proceed|continue|approve|approved|lgtm|done|ack|确认|同意|继续|好的|收到|没问题|行|可以)[.!！。]?$/i; // i18n-ignore
const ERROR_HEADER_RE = /^(?:[A-Z][a-zA-Z0-9]*Error:|Traceback \(most recent call last\):|FATAL:|panic:|ENOENT:|EACCES:|SQLITE_)/;
const STACK_FRAME_RE = /^\s+(?:at\s+.+\(.+:\d+:\d+\)|at\s+\S+:\d+:\d+|File ".+", line \d+)/m;

function sumUsagePromptTokens(usage: TurnUsageMetrics): number | undefined {
  const parts = [usage.inputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens];
  if (parts.every((part) => part === undefined)) return undefined;
  return Math.floor(parts.reduce<number>((acc, part) => acc + (part ?? 0), 0));
}

export function computeContextTokensFromUsage(usage?: TurnUsageMetrics): number | undefined {
  if (!usage) return undefined;
  const promptSum = sumUsagePromptTokens(usage);
  if (promptSum !== undefined && promptSum > 0) return promptSum;
  if (usage.totalContextTokens !== undefined && usage.totalContextTokens >= 0) {
    return Math.floor(usage.totalContextTokens);
  }
  return promptSum === 0 ? 0 : undefined;
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  const cjkCount = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const nonCjk = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').trim();
  const wordTokens = nonCjk ? Math.ceil(nonCjk.split(/\s+/).length * 1.35) : 0;
  return cjkCount + wordTokens;
}

export function capToTokenBudget(text: string, maxTokens = MAX_PERCEIVED_INTENT_TOKENS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || estimateTokenCount(normalized) <= maxTokens) return normalized;
  let lo = 0;
  let hi = normalized.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokenCount(normalized.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return normalized.slice(0, Math.max(1, lo)).trimEnd();
}

function isMentionConfirmationBypass(trimmed: string, mentions?: readonly string[]): boolean {
  const codeStripped = stripCodeFromMarkdown(trimmed);
  const parsedMentions = extractPartnerMentions(codeStripped);
  const hasExplicit = Boolean(mentions?.some((m) => m.trim().length > 0));
  if (!hasExplicit && parsedMentions.length === 0) return false;
  const withoutMentions = codeStripped
    .replace(/(?<![a-zA-Z0-9._-])@[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}(?![a-zA-Z0-9_-])/g, '')
    .trim();
  return !withoutMentions || CONFIRMATION_TOKEN_RE.test(withoutMentions);
}

function isErrorStackTrace(trimmed: string): boolean {
  const stackHits = trimmed.split(/\r?\n/).filter((l) => STACK_FRAME_RE.test(l)).length;
  return stackHits >= 2 || (ERROR_HEADER_RE.test(trimmed) && stackHits >= 1);
}

export function shouldBypassL0Perception(input: BypassGateInput): BypassGateResult {
  const trimmed = input.text.trim();
  if (!trimmed) return { bypass: true, reason: 'explicit_mention_confirmation' };
  if (SLASH_CMD_RE.test(trimmed)) return { bypass: true, reason: 'slash_command' };
  if (isMentionConfirmationBypass(trimmed, input.mentions)) {
    return { bypass: true, reason: 'explicit_mention_confirmation' };
  }
  if (isErrorStackTrace(trimmed)) return { bypass: true, reason: 'error_stack_trace' };
  return { bypass: false };
}

function resolveDelegates(
  selectedIds: readonly string[],
  partners: readonly PerceptionPartnerInfo[],
): string[] {
  const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    const info = partnerMap.get(id);
    if (!info) continue;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
    if (info.delegatesTo && info.delegatesTo.length > 0) {
      for (const target of info.delegatesTo) {
        if (partnerMap.has(target) && !seen.has(target)) {
          seen.add(target);
          out.push(target);
        }
      }
    }
  }
  return out;
}

function resolveHeuristicTargetIds(ctx: L0PerceptionContext): string[] {
  const explicitIds = (ctx.explicitMentions ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean);
  if (explicitIds.length > 0) {
    const partnerByLower = new Map(ctx.partners.map((p) => [p.partnerId.toLowerCase(), p.partnerId]));
    const validExplicit = explicitIds.map((id) => partnerByLower.get(id)).filter((id): id is string => Boolean(id));
    return resolveDelegates(validExplicit, ctx.partners);
  }
  const codeStripped = stripCodeFromMarkdown(ctx.userText);
  const mentionedSet = new Set(extractPartnerMentions(codeStripped));
  const lowerStripped = codeStripped.toLowerCase();
  const explicitHits = ctx.partners
    .filter((p) => mentionedSet.has(p.partnerId.toLowerCase()) || (p.name.trim().length > 0 && lowerStripped.includes(p.name.toLowerCase())))
    .map((p) => p.partnerId);
  const lead = ctx.partners.find((p) => p.role === 'lead') ?? ctx.partners[0];
  const baseTargets = explicitHits.length > 0 ? explicitHits : lead ? [lead.partnerId] : [];
  return resolveDelegates(baseTargets, ctx.partners);
}

function heuristicDistill(ctx: L0PerceptionContext): L0DistillerOutput {
  const immediatePatches: DigestPatch[] = [];
  const revokeMatch = ctx.userText.match(/(?:revoke|forget|取消|作废|移除)\s+([GWSU]-\d+)/i); // i18n-ignore
  if (revokeMatch) {
    immediatePatches.push({ op: 'REVOKE', targetKeyId: revokeMatch[1].toUpperCase() });
  }
  const supersedeMatch = ctx.userText.match(/(?:replace|supersede|更新|替换)\s+([GWSU]-\d+)\s*(?:with|to|为|:)\s*(.+)$/i); // i18n-ignore
  if (supersedeMatch) {
    immediatePatches.push({
      op: 'SUPERSEDE',
      targetKeyId: supersedeMatch[1].toUpperCase(),
      content: supersedeMatch[2].trim().slice(0, 180),
    });
  }

  const targetPartnerIds = resolveHeuristicTargetIds(ctx);

  const touchHint = ctx.workspaceTouchpoints.length > 0
    ? ` files=${ctx.workspaceTouchpoints.slice(0, 3).join(',')}`
    : '';
  const stateHint = ctx.groupDigests.slice(0, 2).map((d) => `${d.keyId}:${d.content}`).join('; ');
  const rawIntent = `route=[${targetPartnerIds.join(',')}] goal="${ctx.userText.trim().slice(0, 120)}"${touchHint}${stateHint ? ` state=(${stateHint})` : ''}`;
  return {
    targetPartnerIds,
    immediatePatches,
    perceivedIntent: capToTokenBudget(rawIntent, MAX_PERCEIVED_INTENT_TOKENS),
  };
}

function buildBypassPerceptionResult(
  input: DistillPreTurnInput,
  bypassReason: BypassGateResult['reason'],
): PreTurnPerceptionResult {
  const mentions = resolveEffectivePostMessageMentions(input.userText, input.explicitMentions);
  const partnerByLower = new Map(input.partners.map((p) => [p.partnerId.toLowerCase(), p.partnerId]));
  const normalizedMentions = mentions
    .map((id) => partnerByLower.get(id.toLowerCase()) ?? id)
    .filter(Boolean);
  const targetPartnerIds = resolveDelegates(
    normalizedMentions.length > 0 ? normalizedMentions : input.partners.slice(0, 1).map((p) => p.partnerId),
    input.partners,
  );
  return { bypassed: true, bypassReason, targetPartnerIds, immediatePatches: [], perceivedIntent: '' };
}

export async function distillPreTurnIntent(input: DistillPreTurnInput): Promise<PreTurnPerceptionResult> {
  const gate = shouldBypassL0Perception({
    text: input.userText,
    knownPartnerIds: input.partners.map((p) => p.partnerId),
    mentions: input.explicitMentions,
  });
  if (gate.bypass) return buildBypassPerceptionResult(input, gate.reason);

  const globalDigests = input.store.listDigests({ scopeType: 'global', status: 'active' });
  const workspaceDigests = input.store.listDigests({
    scopeType: 'workspace',
    conversationId: input.conversationId,
    status: 'active',
  });
  const groupDigests = input.store.listDigests({
    scopeType: 'group',
    conversationId: input.conversationId,
    status: 'active',
  });
  const recentEntries = input.store
    .listEntries(input.conversationId, { threadId: input.threadId, archived: false, limit: 20, order: 'desc' })
    .reverse();

  const ctx: L0PerceptionContext = {
    userText: input.userText,
    globalDigests,
    workspaceDigests,
    groupDigests,
    recentEntries,
    workspaceTouchpoints: input.workspaceTouchpoints ?? [],
    partners: input.partners,
    explicitMentions: input.explicitMentions,
    actor: input.actor,
  };
  const output = input.distiller ? await input.distiller(ctx) : heuristicDistill(ctx);
  const immediatePatches = filterDigestPatchesForActorIsolation(output.immediatePatches, input.actor?.isLocalHost ?? true).allowed;
  if (input.applyPatches !== false && immediatePatches.length > 0) {
    input.store.applyDigestPatches(input.conversationId, immediatePatches);
  }
  return {
    bypassed: false,
    targetPartnerIds: resolveDelegates(output.targetPartnerIds, input.partners),
    immediatePatches,
    perceivedIntent: capToTokenBudget(formatPerceivedIntentForActor(output.perceivedIntent, input.actor), MAX_PERCEIVED_INTENT_TOKENS),
  };
}

function formatEntryLine(entry: BlackboardEntryRecord): string {
  return `- E-${entry.entrySeq} [${entry.actorId}] ${entry.summary}`;
}

function hasValidHotLease(
  cursor: ReturnType<GroupBlackboardStore['getCursor']>,
  currentEpoch: number,
  nowMs: number,
  ttlMs: number,
): boolean {
  if (!cursor || cursor.lastSeenEntrySeq <= 0 || cursor.leaseEpoch !== currentEpoch) return false;
  return cursor.lastTurnAtMs > 0 && nowMs - cursor.lastTurnAtMs <= ttlMs;
}

function resolveOutboundMode(
  input: AssembleOutboundPromptInput,
  cursor: ReturnType<GroupBlackboardStore['getCursor']>,
  currentEpoch: number,
): 'delta' | 'snapshot' {
  if (input.forceFresh || (cursor && cursor.leaseEpoch !== currentEpoch)) return 'snapshot';
  if (input.hasActiveEngineSession !== undefined) {
    return input.hasActiveEngineSession ? 'delta' : 'snapshot';
  }
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.hotLeaseTtlMs ?? DEFAULT_HOT_LEASE_TTL_MS;
  return hasValidHotLease(cursor, currentEpoch, nowMs, ttlMs) ? 'delta' : 'snapshot';
}

function buildBlackboardSection(
  input: AssembleOutboundPromptInput,
  cursor: ReturnType<GroupBlackboardStore['getCursor']>,
  currentEpoch: number,
  mode: 'delta' | 'snapshot',
): { block: string; includedEntryCount: number } {
  const lines: string[] = [];
  if (mode === 'delta') {
    const afterSeq = cursor?.lastSeenEntrySeq ?? 0;
    const deltaEntries = input.store.listEntriesSince(input.conversationId, afterSeq, input.threadId);
    lines.push(`<group_blackboard mode="delta" lease_epoch="${currentEpoch}" after_seq="${afterSeq}">`);
    for (const entry of deltaEntries) lines.push(formatEntryLine(entry));
    lines.push('</group_blackboard>');
    return { block: lines.join('\n'), includedEntryCount: deltaEntries.length };
  }
  const globalDigests = input.store.listDigests({ scopeType: 'global', status: 'active' });
  const workspaceDigests = input.store.listDigests({
    scopeType: 'workspace', conversationId: input.conversationId, status: 'active',
  });
  const groupDigests = input.store.listDigests({
    scopeType: 'group', conversationId: input.conversationId, status: 'active',
  });
  const recentEntries = input.store
    .listEntries(input.conversationId, { threadId: input.threadId, archived: false, limit: 20, order: 'desc' })
    .reverse();
  lines.push(`<group_blackboard mode="snapshot" lease_epoch="${currentEpoch}">`);
  for (const d of [...globalDigests, ...workspaceDigests, ...groupDigests]) lines.push(`- ${d.keyId}: ${d.content}`);
  for (const entry of recentEntries) lines.push(formatEntryLine(entry));
  lines.push('</group_blackboard>');
  return { block: lines.join('\n'), includedEntryCount: recentEntries.length };
}

function resolveRoster(input: AssembleOutboundPromptInput, mode: 'delta' | 'snapshot') {
  return input.rosterBlock?.trim() || input.resolveRosterBlock?.(mode)?.trim();
}

function appendOptionalOutboundSections(
  sections: string[],
  input: AssembleOutboundPromptInput,
  mode: 'delta' | 'snapshot',
  cursor: ReturnType<GroupBlackboardStore['getCursor']>,
  trimmedHandoff: string | undefined,
): void {
  if (!trimmedHandoff?.includes('## L1.5')) {
    const affairsBlock = buildAffairsPromptBlock({
      mode, affairs: input.affairs, workflow: input.workflow, afterMs: resolveAfterMs(input, cursor),
    });
    if (affairsBlock) sections.push(affairsBlock);
  }
  const roster = resolveRoster(input, mode);
  if (roster) sections.push(roster);
  if (trimmedHandoff) sections.push(trimmedHandoff);
  const intent = input.perceivedIntent?.trim();
  if (intent) sections.push(`<perceived_intent>\n${capToTokenBudget(intent)}\n</perceived_intent>`);
}

export function assembleBlackboardOutboundPrompt(
  input: AssembleOutboundPromptInput,
): AssembleOutboundPromptResult {
  const cursor = input.store.getCursor(input.conversationId, input.partnerId, input.threadId);
  const currentEpoch = input.store.getGroupLeaseEpoch(input.conversationId, input.threadId);
  const mode = resolveOutboundMode(input, cursor, currentEpoch);
  const trimmedHandoff = mode === 'snapshot' ? input.handoffPrompt?.trim() : undefined;
  const { block, includedEntryCount } = trimmedHandoff
    ? { block: `<group_blackboard mode="handoff_carried" lease_epoch="${currentEpoch}" />`, includedEntryCount: 0 }
    : buildBlackboardSection(input, cursor, currentEpoch, mode);
  const briefText = input.companionBrief?.briefText?.trim();
  const userSection = briefText
    ? `${input.userText}\n\n<companion_brief>\n${briefText}\n</companion_brief>`
    : input.userText;
  const sections = [userSection, block];
  appendOptionalOutboundSections(sections, input, mode, cursor, trimmedHandoff);
  return {
    prompt: sections.join('\n\n'),
    mode,
    leaseEpoch: currentEpoch,
    includedEntryCount,
  };
}

export function buildToolFootprintDigest(input: {
  readonly summary: string;
  readonly rawBytes: number;
  readonly touchedFiles?: readonly string[];
}): string {
  const files = input.touchedFiles && input.touchedFiles.length > 0 ? input.touchedFiles.join(',') : 'none';
  return `${input.summary.trim()} [raw:${Math.max(0, Math.floor(input.rawBytes))}b] [files:${files}]`;
}

export interface RecordPostTurnEntryInput {
  readonly conversationId: string; readonly threadId?: string | null;
  readonly actorId: string;
  readonly summary: string;
  readonly cwd?: string | null;
  readonly fact?: string | null;
  readonly inferredIntent?: string | null;
  readonly rawMessageId?: string;
  readonly rawBytes: number;
  readonly touchedFiles?: readonly string[];
  readonly updateCursorPartnerId?: string;
  readonly contextTokens?: number;
  readonly usage?: TurnUsageMetrics;
  readonly deltaTokensEstimate?: number;
  readonly estimatedTokens?: number;
  readonly payload?: BlackboardEntryPayload | null;
  readonly affairId?: string | null;
  readonly topic?: string | null;
  readonly subIndex?: number;
}

export function recordPostTurnEntry(
  store: GroupBlackboardStore,
  input: RecordPostTurnEntryInput,
): BlackboardEntryRecord {
  const formattedSummary = buildToolFootprintDigest({
    summary: input.summary,
    rawBytes: input.rawBytes,
    touchedFiles: input.touchedFiles,
  });
  const entry = store.appendEntry({
    conversationId: input.conversationId, threadId: input.threadId,
    actorId: input.actorId,
    summary: formattedSummary,
    cwd: input.cwd,
    fact: input.fact,
    inferredIntent: input.inferredIntent,
    rawMessageId: input.rawMessageId,
    rawBytes: input.rawBytes,
    touchedFiles: input.touchedFiles,
    payload: input.payload,
    affairId: input.affairId,
    topic: input.topic,
    subIndex: input.subIndex,
  });
  if (input.updateCursorPartnerId) {
    const existing = store.getCursor(input.conversationId, input.updateCursorPartnerId, input.threadId);
    const explicitTokens =
      input.contextTokens ?? computeContextTokensFromUsage(input.usage) ?? input.estimatedTokens;
    const prevTokens = existing?.estimatedTokens ?? 0;
    const deltaTokens = Math.max(0, Math.floor(input.deltaTokensEstimate ?? estimateTokenCount(formattedSummary)));
    const nextTokens = explicitTokens !== undefined ? Math.max(0, Math.floor(explicitTokens)) : prevTokens + deltaTokens;
    store.upsertCursor({
      conversationId: input.conversationId, threadId: input.threadId,
      partnerId: input.updateCursorPartnerId,
      lastSeenEntrySeq: entry.entrySeq,
      lastTurnAtMs: Date.now(),
      estimatedTokens: nextTokens,
    });
  }
  return entry;
}

function resolveAfterMs(input: AssembleOutboundPromptInput, cursor: ReturnType<GroupBlackboardStore['getCursor']>) {
  return input.sinceMs ?? cursor?.lastTurnAtMs ?? null;
}
