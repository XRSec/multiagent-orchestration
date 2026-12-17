/**
 * Purpose: Companion 1:1 memory distillation service with optional LLM runner and deterministic rule-based fallback.
 * Context: Extracts durable preferences, decisions, facts, and workflows per turn into PartnerMemoryStore (Track T132 / A-30).
 * Exports/Usage: Export MemoryScribeTurnInput, MemoryScribeCandidate, MemoryScribeRunnerFn, MemoryScribeResult, MemoryScribeOptions, MemoryScribeService, extractFallbackMemoryCandidates, parseMemoryScribeOutput.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:crypto), ./companion-distiller-prompts.ts, ./partner-memory-store.ts.
 */
import { createHash } from 'node:crypto';
import type { MessageActorAttribution } from './actor-isolation-guard.ts';
import { stripCodeFences } from './companion-distiller-prompts.ts';
import type {
  PartnerMemoryCategory,
  PartnerMemoryRecord,
  PartnerMemoryStore,
} from './partner-memory-store.ts';

export interface MemoryScribeTurnInput {
  readonly partnerId: string;
  readonly conversationId: string;
  readonly workspaceRoot?: string | null;
  readonly userMessage: string;
  readonly assistantReply: string;
  readonly existingMemories?: readonly PartnerMemoryRecord[];
  readonly isLocalHostUser?: boolean;
  readonly actor?: MessageActorAttribution;
}

export interface MemoryScribeCandidate {
  readonly category: PartnerMemoryCategory;
  readonly keySlug: string;
  readonly content: string;
  readonly confidence: number;
  readonly workspaceRoot?: string | null;
}

export type MemoryScribeRunnerFn = (
  prompt: string,
  input: MemoryScribeTurnInput,
) => Promise<string | readonly MemoryScribeCandidate[]> | string | readonly MemoryScribeCandidate[];

export interface MemoryScribeResult {
  readonly source: 'llm' | 'fallback';
  readonly candidates: readonly MemoryScribeCandidate[];
  readonly written: readonly PartnerMemoryRecord[];
  readonly skippedCount: number;
  readonly prunedCount: number;
  readonly skippedReason?: 'remote_peer_actor';
}

export interface MemoryScribeOptions {
  readonly store: PartnerMemoryStore;
  readonly runner?: MemoryScribeRunnerFn;
  readonly minConfidence?: number;
  readonly maxWritesPerTurn?: number;
  readonly maxActiveMemories?: number;
}

const VALID_CATEGORIES = new Set<PartnerMemoryCategory>(['preference', 'decision', 'fact', 'workflow']);
const DEFAULT_MIN_CONFIDENCE = 0.5;
const DEFAULT_MAX_WRITES_PER_TURN = 5;
const DEFAULT_MAX_ACTIVE_MEMORIES = 40;
const MIN_CONTENT_CHARS = 4;
const MAX_CONTENT_CHARS = 280;

const PREF_OR_CONSTRAINT_RE =
  /(?:\b(?:prefer|preference|rather than|instead of|always|never|must|must not|do not|don't|avoid|remember to|make sure)\b|(?:偏好|习惯|倾向|优先用|优先使用|约定|不要|必须|禁止|务必|切记|一律|严禁|不能))/i; // i18n-ignore
const WORKFLOW_HINT_RE =
  /(?:\b(?:test|build|commit|deploy|review|pr|lint|typecheck|workflow|pipeline)\b|(?:流程|步骤|测试|提交|发布|构建|检查))/i; // i18n-ignore
const DECISION_RE =
  /(?:\b(?:decided|decision|we agreed|standardize on|architecture)\b|(?:决定|定下来|统一用|拍板|架构选型))/i; // i18n-ignore
const ONLY_PUNCT_RE = /^[\p{P}\p{S}\s]+$/u;

function sanitizeKeySlug(raw: string, fallbackPrefix: string, content: string): string {
  const asciiSlug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (asciiSlug.length >= 3) return asciiSlug;
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 8);
  return `${fallbackPrefix}-${hash}`;
}

function classifyFallbackLine(line: string): { category: PartnerMemoryCategory; confidence: number } | null {
  if (PREF_OR_CONSTRAINT_RE.test(line)) {
    return WORKFLOW_HINT_RE.test(line)
      ? { category: 'workflow', confidence: 0.8 }
      : { category: 'preference', confidence: 0.78 };
  }
  if (DECISION_RE.test(line)) {
    return { category: 'decision', confidence: 0.75 };
  }
  return null;
}

export function extractFallbackMemoryCandidates(input: MemoryScribeTurnInput): MemoryScribeCandidate[] {
  const text = input.userMessage.trim();
  if (!text) return [];
  const segments = text
    .split(/\r?\n+|(?<=[.!?。！？;；])\s*/)
    .map((part) => part.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((part) => part.length >= 6 && part.length <= MAX_CONTENT_CHARS);

  const seenSlugs = new Set<string>();
  const results: MemoryScribeCandidate[] = [];
  for (const segment of segments) {
    const matched = classifyFallbackLine(segment);
    if (!matched) continue;
    const keySlug = sanitizeKeySlug(segment.split(/\s+/).slice(0, 5).join('-'), matched.category, segment);
    if (seenSlugs.has(keySlug)) continue;
    seenSlugs.add(keySlug);
    results.push({
      category: matched.category,
      keySlug,
      content: segment,
      confidence: matched.confidence,
      workspaceRoot: input.workspaceRoot,
    });
  }
  return results;
}

function normalizeCandidateItem(raw: unknown): MemoryScribeCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const category = typeof obj.category === 'string' ? obj.category.trim() : '';
  if (!VALID_CATEGORIES.has(category as PartnerMemoryCategory)) return null;
  const content = typeof obj.content === 'string' ? obj.content.replace(/\s+/g, ' ').trim() : '';
  if (!content) return null;
  const rawSlug = typeof obj.keySlug === 'string'
    ? obj.keySlug
    : typeof obj.key_slug === 'string'
      ? obj.key_slug
      : '';
  const keySlug = rawSlug.trim() ? sanitizeKeySlug(rawSlug, category, content) : '';
  if (!keySlug) return null;
  const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence) ? obj.confidence : 0;
  const workspaceRoot = typeof obj.workspaceRoot === 'string' ? obj.workspaceRoot : undefined;
  return {
    category: category as PartnerMemoryCategory,
    keySlug,
    content: content.slice(0, MAX_CONTENT_CHARS),
    confidence,
    workspaceRoot,
  };
}

export function parseMemoryScribeOutput(
  raw: string | readonly MemoryScribeCandidate[],
): MemoryScribeCandidate[] | null {
  if (Array.isArray(raw)) {
    return raw.map(normalizeCandidateItem).filter((item): item is MemoryScribeCandidate => item !== null);
  }
  if (typeof raw !== 'string') return null;
  const cleaned = stripCodeFences(raw);
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).candidates)
        ? ((parsed as Record<string, unknown>).candidates as unknown[])
        : null;
    if (!list) return null;
    return list.map(normalizeCandidateItem).filter((item): item is MemoryScribeCandidate => item !== null);
  } catch {
    return null;
  }
}

export function buildMemoryScribePrompt(input: MemoryScribeTurnInput): string {
  const existingLines = (input.existingMemories ?? [])
    .slice(0, 15)
    .map((m) => `- [${m.category}/${m.keySlug}] ${m.content}`);
  return [
    'Extract durable 1:1 partner companion memories from this conversation turn.',
    'Return ONLY a JSON array of { "category": "preference"|"decision"|"fact"|"workflow", "keySlug": string, "content": string, "confidence": number }.',
    'Reuse an existing keySlug when updating or superseding an existing memory. Return [] if nothing durable was stated.',
    '',
    `Partner: ${input.partnerId}`,
    `Workspace: ${input.workspaceRoot ?? '*'}`,
    ...(existingLines.length > 0 ? ['', 'Existing active memories:', ...existingLines] : []),
    '',
    `User message:\n${input.userMessage.slice(0, 2_000)}`,
    '',
    `Assistant reply:\n${input.assistantReply.slice(0, 1_500)}`,
  ].join('\n');
}

function isQualityCandidate(candidate: MemoryScribeCandidate, minConfidence: number): boolean {
  if (candidate.confidence < minConfidence) return false;
  if (candidate.content.length < MIN_CONTENT_CHARS) return false;
  if (ONLY_PUNCT_RE.test(candidate.content)) return false;
  return true;
}

export class MemoryScribeService {
  readonly store: PartnerMemoryStore;
  readonly #runner?: MemoryScribeRunnerFn;
  readonly #minConfidence: number;
  readonly #maxWritesPerTurn: number;
  readonly #maxActiveMemories: number;

  constructor(options: MemoryScribeOptions) {
    this.store = options.store;
    this.#runner = options.runner;
    this.#minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    this.#maxWritesPerTurn = Math.max(1, Math.floor(options.maxWritesPerTurn ?? DEFAULT_MAX_WRITES_PER_TURN));
    this.#maxActiveMemories = Math.max(1, Math.floor(options.maxActiveMemories ?? DEFAULT_MAX_ACTIVE_MEMORIES));
  }

  private async extractCandidates(
    input: MemoryScribeTurnInput,
  ): Promise<{ source: 'llm' | 'fallback'; candidates: MemoryScribeCandidate[] }> {
    if (!this.#runner) return { source: 'fallback', candidates: extractFallbackMemoryCandidates(input) };
    try {
      const parsed = parseMemoryScribeOutput(await this.#runner(buildMemoryScribePrompt(input), input));
      if (parsed !== null) return { source: 'llm', candidates: parsed };
    } catch {
      // Fail-open to deterministic rule-based extraction when LLM runner fails.
    }
    return { source: 'fallback', candidates: extractFallbackMemoryCandidates(input) };
  }

  async distillAndPersistTurn(input: MemoryScribeTurnInput): Promise<MemoryScribeResult> {
    const isLocalHost = input.isLocalHostUser ?? input.actor?.isLocalHost ?? true;
    if (!isLocalHost) {
      return {
        source: 'fallback',
        candidates: [],
        written: [],
        skippedCount: 0,
        prunedCount: 0,
        skippedReason: 'remote_peer_actor',
      };
    }
    const existing = input.existingMemories
      ?? this.store.listActiveMemories({ partnerId: input.partnerId, workspaceRoot: input.workspaceRoot, limit: 20 });
    const { source, candidates } = await this.extractCandidates({ ...input, existingMemories: existing });
    const selected = candidates
      .filter((c) => isQualityCandidate(c, this.#minConfidence))
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, this.#maxWritesPerTurn);

    const written: PartnerMemoryRecord[] = [];
    const touchedWorkspaces = new Set<string | null | undefined>([input.workspaceRoot]);
    for (const item of selected) {
      const targetWs = item.workspaceRoot ?? input.workspaceRoot;
      touchedWorkspaces.add(targetWs);
      written.push(this.store.upsertMemory({
        partnerId: input.partnerId, workspaceRoot: targetWs, category: item.category,
        keySlug: item.keySlug, content: item.content, sourceConversationId: input.conversationId,
        confidence: item.confidence,
      }));
    }

    let prunedCount = 0;
    for (const ws of touchedWorkspaces) {
      prunedCount += this.store.pruneExcessMemories(input.partnerId, ws, this.#maxActiveMemories);
    }
    return { source, candidates, written, skippedCount: Math.max(0, candidates.length - selected.length), prunedCount };
  }
}
