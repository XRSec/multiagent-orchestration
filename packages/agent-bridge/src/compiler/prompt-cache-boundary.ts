/**
 * Purpose: Explicit PROMPT_CACHE_BOUNDARY static-prefix partitioning, template guard, wire stripping, and builtGen memoization.
 * Context: Mirrors Claude Desktop v18.19841.1 KV-cache prefix preservation across AGY and Claude Code compilers.
 * Exports/Usage: Export PROMPT_CACHE_BOUNDARY, assemblePartitionedPrompt, finalizePromptForWire, splitAtPromptCacheBoundary, assertValidReplaceTemplate, computePromptBuiltGen, and PromptBuildGenerationCache.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and node:crypto.
 */
import { createHash } from 'node:crypto';

export const PROMPT_CACHE_BOUNDARY = '{{promptCacheBoundary}}';

export interface AssemblePartitionedPromptInput {
  readonly staticSections: readonly string[];
  readonly volatileSections?: readonly string[];
}

export interface PartitionedPromptMetadata {
  readonly partitionedPrompt: string;
  readonly wirePrompt: string;
  readonly staticPrefix: string;
  readonly volatileTail: string;
  readonly staticPrefixSha256: string;
}

export interface PromptCacheBoundarySplit {
  readonly staticPrefix: string;
  readonly volatileTail: string;
  readonly hasBoundary: boolean;
  readonly staticPrefixSha256: string;
}

export interface PromptBuildGenEntry {
  readonly builtGen: string;
  readonly staticPrefix: string;
  readonly staticPrefixSha256: string;
  readonly createdAtMs: number;
  readonly lastAccessedAtMs: number;
  readonly hitCount: number;
}

export interface PromptBuildGenCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly size: number;
  readonly maxEntries: number;
}

const CORRUPT_BOUNDARY_RE =
  /\{\{\s*prompt[_-]?cache[_-]?boundary\s*\}\}|\{\{promptCacheBoundary|promptCacheBoundary\}\}|\{promptCacheBoundary\}|promptCacheBoundary/i;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalizeBuiltGenValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeBuiltGenValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeBuiltGenValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function computePromptBuiltGen(input: string | Record<string, unknown>): string {
  const payload = typeof input === 'string' ? input : JSON.stringify(canonicalizeBuiltGenValue(input));
  return sha256Hex(payload);
}

function normalizeSections(sections: readonly string[] | undefined): string[] {
  if (!sections || sections.length === 0) return [];
  const out: string[] = [];
  for (const raw of sections) {
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      out.push(trimmedEnd);
    }
  }
  return out;
}

export function assemblePartitionedPrompt(input: AssemblePartitionedPromptInput): string {
  const staticPrefix = normalizeSections(input.staticSections).join('\n\n');
  const volatileTail = normalizeSections(input.volatileSections).join('\n\n');

  if (staticPrefix.length > 0 && volatileTail.length > 0) {
    return `${staticPrefix}\n\n${PROMPT_CACHE_BOUNDARY}\n\n${volatileTail}\n`;
  }
  if (staticPrefix.length > 0) {
    return `${staticPrefix}\n\n${PROMPT_CACHE_BOUNDARY}\n`;
  }
  if (volatileTail.length > 0) {
    return `${PROMPT_CACHE_BOUNDARY}\n\n${volatileTail}\n`;
  }
  return `${PROMPT_CACHE_BOUNDARY}\n`;
}

function stripTrailingBoundaryGap(before: string, after: string): string {
  const trimmedBefore = before.replace(/\r?\n(?:\r?\n)?$/, '');
  const hadNewline = /\r?\n/.test(before) || /\r?\n/.test(after);
  return trimmedBefore.length > 0 && hadNewline ? `${trimmedBefore}\n` : trimmedBefore;
}

function stripBoundaryOnce(text: string): string {
  const idx = text.indexOf(PROMPT_CACHE_BOUNDARY);
  if (idx === -1) return text;
  const before = text.slice(0, idx);
  const after = text.slice(idx + PROMPT_CACHE_BOUNDARY.length);
  if (before.length === 0) return after.replace(/^\r?\n(?:\r?\n)?/, '');
  if (after.trim().length === 0) return stripTrailingBoundaryGap(before, after);
  if (/\r?\n\r?\n$/.test(before) && /^\r?\n\r?\n/.test(after)) {
    return `${before}${after.replace(/^\r?\n\r?\n/, '')}`;
  }
  if (/\r?\n$/.test(before) && /^\r?\n/.test(after)) {
    return `${before}${after.replace(/^\r?\n/, '')}`;
  }
  return `${before}${after}`;
}

export function finalizePromptForWire(prompt: string): string {
  let result = prompt;
  while (result.includes(PROMPT_CACHE_BOUNDARY)) {
    result = stripBoundaryOnce(result);
  }
  return result;
}

export function splitAtPromptCacheBoundary(prompt: string): PromptCacheBoundarySplit {
  const idx = prompt.indexOf(PROMPT_CACHE_BOUNDARY);
  if (idx === -1) {
    return {
      staticPrefix: prompt,
      volatileTail: '',
      hasBoundary: false,
      staticPrefixSha256: sha256Hex(prompt),
    };
  }
  const rawBefore = prompt.slice(0, idx);
  const rawAfter = prompt.slice(idx + PROMPT_CACHE_BOUNDARY.length);
  const staticPrefix = rawBefore.replace(/\r?\n(?:\r?\n)?$/, '');
  const volatileTail = rawAfter.replace(/^\r?\n(?:\r?\n)?/, '');
  return {
    staticPrefix,
    volatileTail,
    hasBoundary: true,
    staticPrefixSha256: sha256Hex(staticPrefix),
  };
}

export function assemblePartitionedPromptWithMetadata(
  input: AssemblePartitionedPromptInput,
): PartitionedPromptMetadata {
  const partitionedPrompt = assemblePartitionedPrompt(input);
  const wirePrompt = finalizePromptForWire(partitionedPrompt);
  const split = splitAtPromptCacheBoundary(partitionedPrompt);
  return {
    partitionedPrompt,
    wirePrompt,
    staticPrefix: split.staticPrefix,
    volatileTail: split.volatileTail,
    staticPrefixSha256: split.staticPrefixSha256,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) return count;
    count += 1;
    offset = idx + needle.length;
  }
}

function assertSingleBoundaryMarker(template: string, prefix: string): void {
  const count = countOccurrences(template, PROMPT_CACHE_BOUNDARY);
  if (count === 0) {
    const hint = CORRUPT_BOUNDARY_RE.test(template) ? ' (corrupted boundary marker detected)' : '';
    throw new Error(`${prefix}replace-mode text must contain ${PROMPT_CACHE_BOUNDARY}${hint}.`);
  }
  if (count > 1) {
    throw new Error(
      `${prefix}replace-mode text must contain ${PROMPT_CACHE_BOUNDARY} exactly once (found ${count}).`,
    );
  }
  const idx = template.indexOf(PROMPT_CACHE_BOUNDARY);
  const prevChar = idx > 0 ? template[idx - 1] : '';
  const nextChar = template[idx + PROMPT_CACHE_BOUNDARY.length] ?? '';
  if (prevChar === '{' || nextChar === '}') {
    throw new Error(`${prefix}replace-mode text contains corrupted ${PROMPT_CACHE_BOUNDARY} braces.`);
  }
  const remainder = `${template.slice(0, idx)}${template.slice(idx + PROMPT_CACHE_BOUNDARY.length)}`;
  if (CORRUPT_BOUNDARY_RE.test(remainder)) {
    throw new Error(`${prefix}replace-mode text contains duplicate or corrupted promptCacheBoundary markers.`);
  }
}

export function assertValidReplaceTemplate(
  template: string,
  templateLabel?: string,
): PromptCacheBoundarySplit {
  const prefix = templateLabel ? `${templateLabel}: ` : '';
  if (typeof template !== 'string' || template.trim().length === 0) {
    throw new Error(`${prefix}replace-mode template must be a non-empty string containing ${PROMPT_CACHE_BOUNDARY}.`);
  }
  assertSingleBoundaryMarker(template, prefix);
  const split = splitAtPromptCacheBoundary(template);
  if (
    countOccurrences(split.staticPrefix, '[Group Blackboard Contract]') > 1 ||
    countOccurrences(split.staticPrefix, '<harness_subagent_binding') > 1 ||
    countOccurrences(split.staticPrefix, '<harness_execution_guidance') > 1
  ) {
    throw new Error(`${prefix}replace-mode static prefix contains duplicate contract or binding markers.`);
  }
  return split;
}

export function applyReplaceTemplate(
  template: string,
  volatileAppends?: readonly string[],
  templateLabel?: string,
): PartitionedPromptMetadata {
  const split = assertValidReplaceTemplate(template, templateLabel);
  const extraVolatile = normalizeSections(volatileAppends);
  const volatileSections = split.volatileTail.trim().length > 0
    ? [split.volatileTail, ...extraVolatile]
    : extraVolatile;
  return assemblePartitionedPromptWithMetadata({
    staticSections: split.staticPrefix.trim().length > 0 ? [split.staticPrefix] : [],
    volatileSections,
  });
}

export class PromptBuildGenerationCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, PromptBuildGenEntry>();
  #hits = 0;
  #misses = 0;
  #evictions = 0;

  constructor(options?: { readonly maxEntries?: number }) {
    const rawMax = options?.maxEntries ?? 128;
    if (!Number.isFinite(rawMax) || rawMax < 1) {
      throw new Error(`PromptBuildGenerationCache maxEntries must be >= 1 (received ${String(rawMax)}).`);
    }
    this.#maxEntries = Math.floor(rawMax);
  }

  get size(): number {
    return this.#entries.size;
  }

  get stats(): PromptBuildGenCacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      size: this.#entries.size,
      maxEntries: this.#maxEntries,
    };
  }

  has(builtGen: string): boolean {
    return this.#entries.has(builtGen);
  }

  get(builtGen: string): PromptBuildGenEntry | undefined {
    const existing = this.#entries.get(builtGen);
    if (!existing) return undefined;
    this.#entries.delete(builtGen);
    const updated: PromptBuildGenEntry = {
      ...existing,
      lastAccessedAtMs: Date.now(),
      hitCount: existing.hitCount + 1,
    };
    this.#entries.set(builtGen, updated);
    return updated;
  }

  set(builtGen: string, staticPrefix: string): PromptBuildGenEntry {
    if (this.#entries.has(builtGen)) {
      this.#entries.delete(builtGen);
    } else if (this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.#entries.delete(oldestKey);
        this.#evictions += 1;
      }
    }
    const now = Date.now();
    const entry: PromptBuildGenEntry = {
      builtGen,
      staticPrefix,
      staticPrefixSha256: sha256Hex(staticPrefix),
      createdAtMs: now,
      lastAccessedAtMs: now,
      hitCount: 0,
    };
    this.#entries.set(builtGen, entry);
    return entry;
  }

  delete(builtGen: string): boolean {
    return this.#entries.delete(builtGen);
  }

  clear(): void {
    this.#entries.clear();
    this.#hits = 0;
    this.#misses = 0;
    this.#evictions = 0;
  }

  getOrCompute(
    builtGen: string,
    buildStaticPrefix: () => string,
  ): { readonly entry: PromptBuildGenEntry; readonly hit: boolean } {
    const cached = this.get(builtGen);
    if (cached) {
      this.#hits += 1;
      return { entry: cached, hit: true };
    }
    this.#misses += 1;
    const staticPrefix = buildStaticPrefix();
    const entry = this.set(builtGen, staticPrefix);
    return { entry, hit: false };
  }

  async getOrComputeAsync(
    builtGen: string,
    buildStaticPrefix: () => Promise<string> | string,
  ): Promise<{ readonly entry: PromptBuildGenEntry; readonly hit: boolean }> {
    const cached = this.get(builtGen);
    if (cached) {
      this.#hits += 1;
      return { entry: cached, hit: true };
    }
    this.#misses += 1;
    const staticPrefix = await buildStaticPrefix();
    const entry = this.set(builtGen, staticPrefix);
    return { entry, hit: false };
  }

  verifyByteZeroPrefix(builtGen: string, candidatePrompt: string): boolean {
    const cached = this.#entries.get(builtGen);
    if (!cached) return false;
    if (candidatePrompt.includes(PROMPT_CACHE_BOUNDARY)) {
      const split = splitAtPromptCacheBoundary(candidatePrompt);
      return split.staticPrefix === cached.staticPrefix;
    }
    return candidatePrompt.startsWith(cached.staticPrefix);
  }
}
