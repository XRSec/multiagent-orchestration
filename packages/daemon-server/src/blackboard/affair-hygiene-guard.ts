/**
 * Purpose: Pure blackboard affair hygiene guards for title normalization, open-title deduplication, done anti-overwrite, and parent-group matching.
 * Context: Implements Track T177 (A-128) pure matching logic without SQLite dependencies for GroupAffairsStore and WorkflowBlackboardService.
 * Exports/Usage: Export normalizeAffairTitle, isUnrelatedDoneTitleOverwrite, findDuplicateOpenAffair, findMatchingParentOpenAffair, and snapshot helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and ./workflow-types.ts.
 */
import type {
  BlackboardAffairRecord,
  BlackboardAffairStatus,
  GroupAffairsSnapshot,
} from './workflow-types.ts';

export const OPEN_AFFAIR_STATUSES: ReadonlySet<BlackboardAffairStatus> = new Set([
  'todo',
  'in_progress',
  'awaiting_verify',
]);

const AFFAIR_KEY_RE = /^a-(\d+)$/i;
const TRACK_OR_AFFAIR_ID_RE = /(?<![a-z0-9])(t\d+|a-\d+)(?![a-z0-9])/gi;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const LATIN_TOKEN_RE = /[a-z0-9]+/g;

export function normalizeAffairKeyToken(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(AFFAIR_KEY_RE);
  return match ? `A-${match[1]}` : trimmed;
}

export function normalizeAffairTitle(title: string): string {
  if (typeof title !== 'string') return '';
  return title
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingAffairKeyPrefix(normTitle: string): string {
  const stripped = normTitle.replace(/^a \d+\s+/, '').trim();
  return stripped || normTitle;
}

function extractSimilarityUnits(normTitle: string): Set<string> {
  const units = new Set<string>();
  for (const match of normTitle.matchAll(LATIN_TOKEN_RE)) {
    units.add(match[0]);
  }
  for (const match of normTitle.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    if (run.length === 1) {
      units.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      units.add(run.slice(i, i + 2));
    }
  }
  return units;
}

function extractCharBigrams(compact: string): Set<string> {
  const bigrams = new Set<string>();
  if (compact.length <= 1) {
    if (compact) bigrams.add(compact);
    return bigrams;
  }
  for (let i = 0; i < compact.length - 1; i += 1) {
    bigrams.add(compact.slice(i, i + 2));
  }
  return bigrams;
}

function countIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) count += 1;
  }
  return count;
}

interface TitleSimilarityScores {
  readonly tokenJaccard: number;
  readonly tokenOverlap: number;
  readonly bigramDice: number;
  readonly minTokens: number;
  readonly minBigrams: number;
}

function computeTitleSimilarity(normA: string, normB: string): TitleSimilarityScores {
  const unitsA = extractSimilarityUnits(normA);
  const unitsB = extractSimilarityUnits(normB);
  const tokenInter = countIntersection(unitsA, unitsB);
  const tokenUnion = unitsA.size + unitsB.size - tokenInter;
  const minTokens = Math.min(unitsA.size, unitsB.size);
  const tokenJaccard = tokenUnion > 0 ? tokenInter / tokenUnion : 0;
  const tokenOverlap = minTokens > 0 ? tokenInter / minTokens : 0;

  const bigramsA = extractCharBigrams(normA.replace(/\s+/g, ''));
  const bigramsB = extractCharBigrams(normB.replace(/\s+/g, ''));
  const bigramInter = countIntersection(bigramsA, bigramsB);
  const bigramTotal = bigramsA.size + bigramsB.size;
  const bigramDice = bigramTotal > 0 ? (2 * bigramInter) / bigramTotal : 0;

  return {
    tokenJaccard,
    tokenOverlap,
    bigramDice,
    minTokens,
    minBigrams: Math.min(bigramsA.size, bigramsB.size),
  };
}

export function isUnrelatedDoneTitleOverwrite(existingTitle: string, nextTitle: string): boolean {
  const existingNorm = stripLeadingAffairKeyPrefix(normalizeAffairTitle(existingTitle));
  const nextNorm = stripLeadingAffairKeyPrefix(normalizeAffairTitle(nextTitle));
  if (!existingNorm || !nextNorm || existingNorm === nextNorm) return false;
  if (existingNorm.length >= 4 && nextNorm.length >= 4) {
    if (existingNorm.includes(nextNorm) || nextNorm.includes(existingNorm)) return false;
  }
  const scores = computeTitleSimilarity(existingNorm, nextNorm);
  const isRelated =
    scores.tokenJaccard >= 0.25 || scores.tokenOverlap >= 0.5 || scores.bigramDice >= 0.35;
  return !isRelated;
}

export function findDuplicateOpenAffair(
  openAffairs: readonly BlackboardAffairRecord[],
  title: string,
): BlackboardAffairRecord | undefined {
  const targetNorm = normalizeAffairTitle(title);
  if (!targetNorm) return undefined;
  return openAffairs.find(
    (affair) => OPEN_AFFAIR_STATUSES.has(affair.status) && normalizeAffairTitle(affair.title) === targetNorm,
  );
}

function extractTrackAndAffairIds(text: string): Set<string> {
  const ids = new Set<string>();
  const normalized = text.normalize('NFKC');
  for (const match of normalized.matchAll(TRACK_OR_AFFAIR_ID_RE)) {
    ids.add(match[1]!.toLowerCase());
  }
  return ids;
}

function hasHighConfidenceTitleOverlap(sourceTitle: string, candidateTitle: string): boolean {
  const normA = stripLeadingAffairKeyPrefix(normalizeAffairTitle(sourceTitle));
  const normB = stripLeadingAffairKeyPrefix(normalizeAffairTitle(candidateTitle));
  if (!normA || !normB) return false;
  if (normA.length >= 6 && normB.length >= 6 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }
  const scores = computeTitleSimilarity(normA, normB);
  if (scores.minTokens < 2 && scores.minBigrams < 4) return false;
  return (
    scores.tokenJaccard >= 0.45 ||
    (scores.tokenOverlap >= 0.75 && scores.bigramDice >= 0.45) ||
    scores.bigramDice >= 0.6
  );
}

export function findMatchingParentOpenAffair(
  parentOpenAffairs: readonly BlackboardAffairRecord[],
  sourceAffair: BlackboardAffairRecord,
  explicitParentKey?: string,
): BlackboardAffairRecord | undefined {
  const candidates = parentOpenAffairs.filter((affair) => OPEN_AFFAIR_STATUSES.has(affair.status));
  if (candidates.length === 0) return undefined;

  const normExplicit = normalizeAffairKeyToken(explicitParentKey);
  if (normExplicit) {
    return candidates.find((affair) => normalizeAffairKeyToken(affair.affairKey) === normExplicit);
  }

  const sourceNorm = normalizeAffairTitle(sourceAffair.title);
  if (sourceNorm) {
    const exactMatches = candidates.filter((affair) => normalizeAffairTitle(affair.title) === sourceNorm);
    if (exactMatches.length === 1) return exactMatches[0];
    if (exactMatches.length > 1) return undefined;
  }

  const sourceIds = extractTrackAndAffairIds(sourceAffair.title);
  if (sourceIds.size > 0) {
    const idMatches = candidates.filter((affair) => {
      const candIds = extractTrackAndAffairIds(affair.title);
      const normCandKey = normalizeAffairKeyToken(affair.affairKey)?.toLowerCase();
      if (normCandKey && sourceIds.has(normCandKey)) return true;
      return countIntersection(sourceIds, candIds) > 0;
    });
    if (idMatches.length === 1) return idMatches[0];
    if (idMatches.length > 1) return undefined;
  }

  const highMatches = candidates.filter((affair) => hasHighConfidenceTitleOverlap(sourceAffair.title, affair.title));
  return highMatches.length === 1 ? highMatches[0] : undefined;
}

export function collectAffairStatusMap(snapshot: GroupAffairsSnapshot): Map<string, BlackboardAffairStatus> {
  const map = new Map<string, BlackboardAffairStatus>();
  const all = [
    ...snapshot.done,
    ...snapshot.awaitingVerify,
    ...snapshot.inProgress,
    ...snapshot.todo,
    ...(snapshot.dropped ?? []),
  ];
  for (const affair of all) {
    map.set(affair.affairKey, affair.status);
  }
  return map;
}

export function buildSourceSessionSyncOutcome(convId: string, sourceAffair: BlackboardAffairRecord): string {
  const base = `Closed via source-session ${convId} ${sourceAffair.affairKey}`;
  const snippet = sourceAffair.outcome?.replace(/\s+/g, ' ').trim();
  if (!snippet) return base;
  const bounded = snippet.length > 180 ? `${snippet.slice(0, 177)}...` : snippet;
  return `${base}: ${bounded}`;
}
