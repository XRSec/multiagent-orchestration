/**
 * Purpose: Unified barrel and orchestration API for multi-source session scanning, parsing, and handoff.
 * Context: Bridges lock-free Antigravity/Claude scanners, trajectory parsers, global agent resolver, and handoff builder.
 * Exports/Usage: Import scanImportCandidates, parseImportSession, and module helpers from './imports/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import {
  parseAntigravitySession,
  scanAllAntigravityCandidates,
  scanAntigravityRoot,
  type InternalAntigravityCandidate,
} from './antigravity-source.ts';
import { parseClaudeSession, scanClaudeCandidates } from './claude-source.ts';
import { resolvePartnerFromAgent } from './partner-resolver.ts';
import { hasExternalPresenceLock } from './sqlite-snapshot.ts';
import {
  normalizeImportSourceId,
  resolveImportSourceRoots,
  type ImportCandidateSummary,
  type ImportSourceRoots,
  type LegacyImportSourceId,
  type ParsedSessionBundle,
  type ResolvedPartnerSeed,
  type ScanImportCandidatesOptions,
} from './types.ts';

export * from './types.ts';
export { hasExternalPresenceLock, withReadOnlySqliteSnapshot } from './sqlite-snapshot.ts';
export { normalizeToolCall, safeJsonParseObject, truncateToolOutput } from './tool-normalize.ts';
export {
  loadSubagentDescriptors,
  parseAntigravityTranscript,
  resolveAntigravityTranscriptPath,
  scanTranscriptModel,
} from './antigravity-transcript.ts';
export {
  discoverAntigravityVariantDirs,
  parseAntigravitySession,
  resolveAntigravityVariantDir,
  resolveAntigravityVariantLabel,
  scanAllAntigravityCandidates,
  scanAntigravityRoot,
} from './antigravity-source.ts';
export { parseClaudeSession, scanClaudeCandidates } from './claude-source.ts';
export { parseAgentMarkdownFrontmatter, resolvePartnerFromAgent } from './partner-resolver.ts';
export { buildDeterministicHandoffPrompt } from './handoff-builder.ts';

export interface ParsedImportExecutionResult {
  readonly bundle: ParsedSessionBundle;
  readonly partnerSeed: ResolvedPartnerSeed;
  readonly externalPresenceLocked: boolean;
}

export function scanImportCandidates(options?: ScanImportCandidatesOptions): ImportCandidateSummary[] {
  const roots = resolveImportSourceRoots(options?.roots);
  const agy = scanAllAntigravityCandidates(roots, {
    includeInternal: options?.includeInternal,
    importedExternalIds: options?.importedExternalIds,
  }).map((c) => c.summary);
  const claude = scanClaudeCandidates(roots.claudeProjectsDir, options?.importedExternalIds).map((c) => c.summary);
  return [...agy, ...claude].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function findAntigravityCandidate(
  externalId: string,
  roots: ReturnType<typeof resolveImportSourceRoots>,
  includeInternal: boolean,
): InternalAntigravityCandidate | undefined {
  const target = externalId.toLowerCase();
  const candidates = scanAllAntigravityCandidates(roots, { includeInternal });
  return candidates.find((c) => c.summary.externalId.toLowerCase() === target);
}

export function parseImportSession(input: {
  source: LegacyImportSourceId;
  externalId: string;
  roots?: ImportSourceRoots;
  includeInternal?: boolean;
}): ParsedImportExecutionResult {
  const roots = resolveImportSourceRoots(input.roots);
  const normalizedSource = normalizeImportSourceId(input.source);
  if (normalizedSource === 'claude') {
    const target = input.externalId.toLowerCase();
    const candidate = scanClaudeCandidates(roots.claudeProjectsDir).find(
      (c) => c.summary.externalId.toLowerCase() === target,
    );
    if (!candidate) {
      throw new Error(`Claude Code session not found: ${input.externalId}`);
    }
    const partnerSeed = resolvePartnerFromAgent({
      detectedAgent: candidate.summary.detectedAgent,
      model: candidate.summary.model,
      harness: 'claude-code',
      roots,
    });
    const bundle = parseClaudeSession(candidate, partnerSeed.partnerId);
    return { bundle, partnerSeed, externalPresenceLocked: false };
  }

  const candidate = findAntigravityCandidate(
    input.externalId,
    roots,
    input.includeInternal ?? false,
  );
  if (!candidate) {
    throw new Error(`Antigravity session (${normalizedSource}) not found: ${input.externalId}`);
  }
  const partnerSeed = resolvePartnerFromAgent({
    detectedAgent: candidate.summary.detectedAgent,
    model: candidate.summary.model,
    harness: 'agy',
    roots,
  });
  const bundle = parseAntigravitySession(candidate, partnerSeed.partnerId);
  const externalPresenceLocked = hasExternalPresenceLock(candidate.rootDir, candidate.summary.externalId);
  return { bundle, partnerSeed, externalPresenceLocked };
}
