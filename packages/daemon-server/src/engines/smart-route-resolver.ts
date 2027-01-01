/**
 * Purpose: Smart Route resolver ('ordered' & 'auto') and Cindy-aligned recoverable error matrix for multi-source failover.
 * Context: Maps `route:<id>` model selectors to ordered or tier/quota/lease-scored targets while tracking excluded sources.
 * Exports/Usage: Export SMART_ROUTE_PREFIX, inferDefaultSmartRouteSourceTier, resolveSmartRouteTarget, isRecoverableRoutingError, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts-settings.ts.
 */
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  SmartRoutePriorityPreset,
  SmartRouteRecord,
  SmartRouteSource,
  SmartRouteSourceTier,
} from '../contracts-settings.ts';
import { dt } from '../i18n/index.ts';

export const SMART_ROUTE_PREFIX = 'route:';

export type SmartRouteSourceAvailabilityCheck = (source: SmartRouteSource) => boolean;

export interface SmartRouteSourceMetrics {
  readonly remainingPercent?: number | null;
  readonly activeLeases?: number;
}

export type SmartRouteAutoTelemetry = SmartRouteSourceMetrics;

export type SmartRouteSourceMetricsResolver = (source: SmartRouteSource) => SmartRouteSourceMetrics | undefined;

export interface ResolvedSmartRouteTarget {
  readonly routeId: string;
  readonly routeName: string;
  readonly sourceIndex: number;
  readonly totalSources: number;
  readonly sourceKey: string;
  readonly engine: HarnessId;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly effortLevel?: EffortLevel;
  readonly selectionReason?: string;
}

const TIER_RANK: Readonly<Record<SmartRouteSourceTier, number>> = {
  primary: 0,
  secondary: 1,
  fallback: 2,
};

function getPresetLabel(preset: SmartRoutePriorityPreset): string {
  return dt(`smartRoute.preset.${preset}`);
}

function getTierLabel(tier: SmartRouteSourceTier): string {
  return dt(`smartRoute.resolverTier.${tier}`);
}

const FAST_MODEL_PATTERN = /(?:^|[^a-z])(?:flash|haiku|mini|fast|lite)(?:s|lite)?(?:[^a-z]|$)/i;
const TOP_QUALITY_MODEL_PATTERN = /(?:^|[^a-z])(?:opus|reasoning|thinking|max)(?:[^a-z]|$)/i;
const HIGH_QUALITY_MODEL_PATTERN = /(?:^|[^a-z])(?:pro|neon|sonnet)(?:[^a-z]|$)/i;

const NON_RECOVERABLE_PATTERN =
  /(?:context[_ -]?length|context[_ -]?window|max[_ -]?tokens|prompt[_ -]?(?:is[_ -]?)?too[_ -]?long|permission[_ -]?denied|user[_ -]?cancelled|aborted|invalid[_ -]?argument)/i;

const MODEL_ACCESS_DENIED_PATTERN =
  /(?:\bmodel[_ -]?access[_ -]?denied\b|\bdoes\s+not\s+have\s+access\s+to\b|\bnot\s+authorized\s+to\s+(?:use|access)\s+(?:the\s+)?model\b|\bmodel\b\s*(?:[`'"]?[a-z0-9._:/-]+[`'"]?\s+)?is\s+not\s+(?:enabled|authorized|allowed|available)\s+for\s+(?:your|this|the)\s+(?:account|organization|org|project|plan|tier|workspace)\b)/i;

const REFUSAL_BODY_PATTERN =
  /(?:(?<![a-z0-9_-])(?:content[_ -]?refusal|refusal)(?![a-z0-9_-])|(?:stop[_ -]?reason|stopReason)\s*[:=]\s*["']?refusal\b)/i;

const TERMINAL_SESSION_NOT_FOUND_PATTERN =
  /(?:agy_session_not_found|session_not_found|session[\s_-]*not[\s_-]*found|unknown[\s_-]*session|stale[\s_-]*(?:external[\s_-]*)?session|session[\s_-]*(?:expired|gone|closed|deleted)|no\s+such\s+session|-32004\b)/i;

const MODEL_UNAVAILABLE_PATTERN =
  /(?:model[_ -]?not[_ -]?found|\bunknown[_ -]?model(?:[_ -]?key)?\b|\bunavailable[_ -]?model\b|\bunsupported[_ -]?model\b|\bmodel\b\s*[:=]?\s*(?:[`'"]?[a-z0-9._:/-]+[`'"]?\s+)?(?:is\s+)?(?:not\s+found|unavailable|not\s+available|does\s+not\s+exist|not\s+enabled|disabled|not\s+supported\s+(?:by|on|in)\s+(?:this\s+)?(?:provider|endpoint|account|plan|tier))\b|\bno\s+available\s+(?:channel|provider|route|deployment|upstream)\s+for\s+model\b|agent\s+executor\s+error.*model\s+not\s+found)/i;

const EXPLICIT_REQUEST_REJECTION_PATTERN =
  /(?:invalid[_ -]?request[_ -]?error|\binvalid[_ -]?request\b|\bbad[_ -]?request\b|unprocessable[_ -]?entity|validation[_ -]?error|malformed[_ -]?request)/i;

const RECOVERABLE_STATUSES = new Set<number>([401, 402, 403, 429, 500, 502, 503, 504]);
const REJECTION_STATUSES = new Set<number>([400, 404, 413, 422]);

const CODE_STATUS_PATTERN =
  /^(?:http[_ -]?|status[_ -]?|err(?:or)?[_ -]?|gateway[_ -]?|api[_ -]?)?(4\d{2}|5\d{2})$/i;

const ANCHORED_STATUS_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s(\[{,;])(?:api(?:\s+error)?|http(?:\/\d+(?:\.\d+)?)?|https?|status(?:[_ -]?code)?|http[_ -]?status|error[_ -]?code|err[_ -]?code|api[_ -]?error[_ -]?status)\s*[:=#/\-]?\s*(4\d{2}|5\d{2})(?=$|[^0-9])/gi,
  /(?:"code"|'code'|\berror_?code\b|\berrorCode\b|\bstatus\b|\bstatusCode\b|\bstatus_code\b|\bhttpStatus\b|\bhttp_status\b|\bapiErrorStatus\b|\bapi_error_status\b)\s*[:=]\s*["']?(4\d{2}|5\d{2})(?=$|[^0-9])/gi,
  /\b(?:returned|responded\s+with|failed\s+with)\s+(?:status\s+)?(4\d{2}|5\d{2})(?=$|[^0-9])/gi,
  /^\s*(?:\[[A-Z0-9_ -]+\]\s*)?(4\d{2}|5\d{2})(?:\s*$|\s*[:\-–—]|\s+(?:Bad\s+Request|Unauthorized|Payment\s+Required|Forbidden|Not\s+Found|Unprocessable\s+(?:Entity|Content)|Too\s+Many\s+Requests|Rate\s+Limit(?:ed)?|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout|Overloaded)\b)/gi,
  /\b(400|401|402|403|404|413|422|429|500|502|503|504)\s+(?:Bad\s+Request|Unauthorized|Payment\s+Required|Forbidden|Not\s+Found|Unprocessable\s+(?:Entity|Content)|Too\s+Many\s+Requests|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\b/gi,
  /\b(?:Bad\s+Request|Unauthorized|Payment\s+Required|Forbidden|Not\s+Found|Unprocessable\s+(?:Entity|Content)|Too\s+Many\s+Requests|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\s*[:=-]?\s*(400|401|402|403|404|413|422|429|500|502|503|504)(?=$|[^0-9])/gi,
];

const RECOVERABLE_TOKEN_PATTERN =
  /(?:rate[_ -]?limit|insufficient[_ -]?quota|quota|overloaded|capacity|unavailable|model[_ -]?not[_ -]?found|authentication|billing|timeout|timed[_ -]?out|etimedout|econnreset)/i;

export function normalizeSmartRoutePriorityPreset(
  preset?: SmartRoutePriorityPreset | null,
): SmartRoutePriorityPreset {
  if (preset === 'speed' || preset === 'balanced' || preset === 'quality') return preset;
  return 'balanced';
}

export function normalizeSmartRouteSourceWeight(weight?: number | null): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return 50;
  return Math.min(100, Math.max(1, Math.round(weight)));
}

export function isSmartRouteModelId(modelId?: string | null): boolean {
  if (typeof modelId !== 'string' || !modelId.startsWith(SMART_ROUTE_PREFIX)) return false;
  return modelId.slice(SMART_ROUTE_PREFIX.length).trim().length > 0;
}

export function extractSmartRouteId(modelId: string): string | null {
  if (typeof modelId !== 'string' || !modelId.startsWith(SMART_ROUTE_PREFIX)) return null;
  const routeId = modelId.slice(SMART_ROUTE_PREFIX.length).trim();
  return routeId.length > 0 ? routeId : null;
}

export function buildSmartRouteSourceKey(source: SmartRouteSource): string {
  return `${source.engine}:${source.providerId ?? ''}:${source.modelId}`;
}

export function inferDefaultSmartRouteSourceTier(
  source: Pick<SmartRouteSource, 'engine' | 'providerId' | 'tier'>,
): SmartRouteSourceTier {
  if (source.tier) return source.tier;
  if (source.engine === 'agy' && !source.providerId) return 'primary';
  return 'fallback';
}

function resolveWinnerSourceFromRoute(
  route: SmartRouteRecord,
  winner: ResolvedSmartRouteTarget | SmartRouteSource,
): { readonly source: SmartRouteSource; readonly sourceIndex: number } {
  if ('sourceIndex' in winner) {
    const matched = route.sources[winner.sourceIndex];
    if (matched) return { source: matched, sourceIndex: winner.sourceIndex };
    return {
      source: {
        engine: winner.engine,
        modelId: winner.modelId,
        ...(winner.providerId !== undefined ? { providerId: winner.providerId } : {}),
        ...(winner.providerName !== undefined ? { providerName: winner.providerName } : {}),
        ...(winner.effortLevel !== undefined ? { effortLevel: winner.effortLevel } : {}),
      },
      sourceIndex: winner.sourceIndex,
    };
  }
  const key = buildSmartRouteSourceKey(winner);
  const idx = route.sources.findIndex((s) => buildSmartRouteSourceKey(s) === key);
  return { source: winner, sourceIndex: idx };
}

function formatAutoTraitPart(modelId: string, preset: SmartRoutePriorityPreset): string | null {
  if (preset === 'speed' && FAST_MODEL_PATTERN.test(modelId)) return dt('smartRoute.resolver.traitFast');
  if (preset === 'quality' && (TOP_QUALITY_MODEL_PATTERN.test(modelId) || HIGH_QUALITY_MODEL_PATTERN.test(modelId))) {
    return dt('smartRoute.resolver.traitQuality');
  }
  return null;
}

export function describeSmartRouteSelectionReason(
  route: SmartRouteRecord,
  winner: ResolvedSmartRouteTarget | SmartRouteSource,
  metrics?: SmartRouteSourceMetrics,
): string {
  const { source, sourceIndex } = resolveWinnerSourceFromRoute(route, winner);
  const weight = normalizeSmartRouteSourceWeight(source.weight);
  if (route.strategy !== 'auto') {
    const orderPart =
      sourceIndex >= 0
        ? dt('smartRoute.resolver.orderAt', { index: sourceIndex + 1 })
        : dt('smartRoute.resolver.orderAvailable');
    return dt('smartRoute.resolver.orderedReason', { orderPart, modelId: source.modelId, weight });
  }
  const preset = normalizeSmartRoutePriorityPreset(route.priorityPreset);
  const tier = inferDefaultSmartRouteSourceTier(source);
  const extras: string[] = [dt('smartRoute.resolver.weightMetric', { weight })];
  const trait = formatAutoTraitPart(source.modelId, preset);
  if (trait) extras.push(trait);
  if (typeof metrics?.remainingPercent === 'number' && Number.isFinite(metrics.remainingPercent)) {
    extras.push(dt('smartRoute.resolver.remainingMetric', { percent: Math.round(metrics.remainingPercent) }));
  }
  if (typeof metrics?.activeLeases === 'number' && Number.isFinite(metrics.activeLeases)) {
    extras.push(dt('smartRoute.resolver.leasesMetric', { count: metrics.activeLeases }));
  }
  return dt('smartRoute.resolver.autoReason', {
    preset: getPresetLabel(preset),
    tier: getTierLabel(tier),
    modelId: source.modelId,
    extras: extras.join(' · '),
  });
}

function toResolvedTarget(
  route: SmartRouteRecord,
  source: SmartRouteSource,
  sourceIndex: number,
  sourceKey: string,
  metrics?: SmartRouteSourceMetrics,
): ResolvedSmartRouteTarget {
  const target: ResolvedSmartRouteTarget = {
    routeId: route.id,
    routeName: route.name,
    sourceIndex,
    totalSources: route.sources.length,
    sourceKey,
    engine: source.engine,
    modelId: source.modelId,
    ...(source.providerId !== undefined ? { providerId: source.providerId } : {}),
    ...(source.providerName !== undefined ? { providerName: source.providerName } : {}),
    ...(source.effortLevel !== undefined ? { effortLevel: source.effortLevel } : {}),
  };
  return {
    ...target,
    selectionReason: describeSmartRouteSelectionReason(route, target, metrics),
  };
}

interface ScoredAutoCandidate {
  readonly source: SmartRouteSource;
  readonly sourceKey: string;
  readonly sourceIndex: number;
  readonly tierRank: number;
  readonly weight: number;
  readonly remainingPercent: number;
  readonly activeLeases: number;
  readonly presetScore: number;
  readonly metrics?: SmartRouteSourceMetrics;
}

function scoreModelAffinityForPreset(modelId: string, preset: SmartRoutePriorityPreset): number {
  if (preset === 'speed') return FAST_MODEL_PATTERN.test(modelId) ? 40 : 0;
  if (preset === 'quality') {
    if (TOP_QUALITY_MODEL_PATTERN.test(modelId)) return 36;
    return HIGH_QUALITY_MODEL_PATTERN.test(modelId) ? 30 : 0;
  }
  return 0;
}

function computePresetScore(
  preset: SmartRoutePriorityPreset,
  tierRank: number,
  weight: number,
  remainingPercent: number,
  activeLeases: number,
  modelId: string,
): number {
  const affinity = scoreModelAffinityForPreset(modelId, preset);
  const clampedLeases = Math.min(Math.max(0, activeLeases), 20);
  if (preset === 'speed') {
    return affinity + (2 - tierRank) * 15 + weight * 0.4 - clampedLeases * 6 + remainingPercent * 0.1;
  }
  if (preset === 'quality') {
    return (2 - tierRank) * 25 + affinity + weight * 0.35 + remainingPercent * 0.15 - clampedLeases * 1.5;
  }
  return 0;
}

function scoreAutoCandidate(
  source: SmartRouteSource,
  sourceIndex: number,
  sourceKey: string,
  preset: SmartRoutePriorityPreset,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ScoredAutoCandidate {
  const tier = inferDefaultSmartRouteSourceTier(source);
  const tierRank = TIER_RANK[tier];
  const weight = normalizeSmartRouteSourceWeight(source.weight);
  const metrics = getSourceMetrics?.(source);
  const rawPercent = metrics?.remainingPercent;
  const remainingPercent = typeof rawPercent === 'number' && Number.isFinite(rawPercent) ? rawPercent : 100;
  const rawLeases = metrics?.activeLeases;
  const activeLeases = typeof rawLeases === 'number' && Number.isFinite(rawLeases) ? rawLeases : 0;
  const presetScore = computePresetScore(preset, tierRank, weight, remainingPercent, activeLeases, source.modelId);
  return { source, sourceKey, sourceIndex, tierRank, weight, remainingPercent, activeLeases, presetScore, metrics };
}

function compareAutoCandidates(
  a: ScoredAutoCandidate,
  b: ScoredAutoCandidate,
  preset: SmartRoutePriorityPreset,
): number {
  if (preset !== 'balanced') {
    const scoreDiff = b.presetScore - a.presetScore;
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
  }
  if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
  if (a.weight !== b.weight) return b.weight - a.weight;
  if (preset === 'speed') {
    if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
    if (a.remainingPercent !== b.remainingPercent) return b.remainingPercent - a.remainingPercent;
    return a.sourceIndex - b.sourceIndex;
  }
  if (a.remainingPercent !== b.remainingPercent) return b.remainingPercent - a.remainingPercent;
  if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
  return a.sourceIndex - b.sourceIndex;
}

function resolveOrderedTarget(
  route: SmartRouteRecord,
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
): ResolvedSmartRouteTarget | null {
  for (let i = 0; i < route.sources.length; i += 1) {
    const source = route.sources[i];
    const sourceKey = buildSmartRouteSourceKey(source);
    if (excludedSourceKeys?.has(sourceKey)) continue;
    if (isSourceAvailable && !isSourceAvailable(source)) continue;
    return toResolvedTarget(route, source, i, sourceKey);
  }
  return null;
}

function resolveAutoTarget(
  route: SmartRouteRecord,
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ResolvedSmartRouteTarget | null {
  const preset = normalizeSmartRoutePriorityPreset(route.priorityPreset);
  const candidates: ScoredAutoCandidate[] = [];
  for (let i = 0; i < route.sources.length; i += 1) {
    const source = route.sources[i];
    const sourceKey = buildSmartRouteSourceKey(source);
    if (excludedSourceKeys?.has(sourceKey)) continue;
    if (isSourceAvailable && !isSourceAvailable(source)) continue;
    candidates.push(scoreAutoCandidate(source, i, sourceKey, preset, getSourceMetrics));
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareAutoCandidates(a, b, preset));
  const winner = candidates[0];
  return toResolvedTarget(route, winner.source, winner.sourceIndex, winner.sourceKey, winner.metrics);
}

export function resolveSmartRouteTarget(
  modelId: string | null | undefined,
  routes: readonly SmartRouteRecord[],
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ResolvedSmartRouteTarget | null {
  if (!modelId || !isSmartRouteModelId(modelId)) return null;
  const routeId = extractSmartRouteId(modelId);
  if (!routeId) return null;
  const route = routes.find((candidate) => candidate.id === routeId);
  if (!route || route.sources.length === 0) return null;
  if (route.strategy === 'auto') {
    return resolveAutoTarget(route, excludedSourceKeys, isSourceAvailable, getSourceMetrics);
  }
  return resolveOrderedTarget(route, excludedSourceKeys, isSourceAvailable);
}

function collectAnchoredStatuses(text: string, out: Set<number>): void {
  if (!text) return;
  for (const pattern of ANCHORED_STATUS_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n >= 400 && n <= 599) out.add(n);
    }
  }
}

function extractAnchoredHttpStatuses(
  errorCode?: string | null,
  errorMessage?: string | null,
): Set<number> {
  const out = new Set<number>();
  const trimmedCode = (errorCode ?? '').trim();
  if (trimmedCode) {
    const codeMatch = CODE_STATUS_PATTERN.exec(trimmedCode);
    if (codeMatch?.[1]) out.add(Number(codeMatch[1]));
    collectAnchoredStatuses(trimmedCode, out);
  }
  collectAnchoredStatuses((errorMessage ?? '').trim(), out);
  return out;
}

function hasAnyStatus(statuses: ReadonlySet<number>, target: ReadonlySet<number>): boolean {
  for (const code of statuses) {
    if (target.has(code)) return true;
  }
  return false;
}

function isNonRecoverableRefusal(errorCode?: string | null, errorMessage?: string | null): boolean {
  const code = (errorCode ?? '').trim();
  if (/^refusal$/i.test(code)) return true;
  const sanitized = `${code} ${errorMessage ?? ''}`
    .replace(/session[_ -]?login[_ -]?refusal/gi, '')
    .replace(/\blogin[_ -]?refusal\b/gi, '')
    .trim();
  return sanitized.length > 0 && REFUSAL_BODY_PATTERN.test(sanitized);
}

export function isRecoverableRoutingError(
  errorCode?: string | null,
  errorMessage?: string | null,
): boolean {
  const haystack = `${errorCode ?? ''} ${errorMessage ?? ''}`.trim();
  if (haystack.length === 0) return false;
  if (isNonRecoverableRefusal(errorCode, errorMessage) || NON_RECOVERABLE_PATTERN.test(haystack)) {
    return false;
  }

  const isModelUnavailable = MODEL_UNAVAILABLE_PATTERN.test(haystack) || MODEL_ACCESS_DENIED_PATTERN.test(haystack);
  const isTerminalNotFound =
    TERMINAL_SESSION_NOT_FOUND_PATTERN.test(haystack) ||
    (errorCode ?? '').trim().toUpperCase() === 'NOT_FOUND';
  if (isTerminalNotFound && !isModelUnavailable) return false;
  if (isModelUnavailable) return true;

  const statuses = extractAnchoredHttpStatuses(errorCode, errorMessage);
  if (hasAnyStatus(statuses, REJECTION_STATUSES) || EXPLICIT_REQUEST_REJECTION_PATTERN.test(haystack)) {
    return false;
  }
  if (hasAnyStatus(statuses, RECOVERABLE_STATUSES)) return true;
  return RECOVERABLE_TOKEN_PATTERN.test(haystack);
}
