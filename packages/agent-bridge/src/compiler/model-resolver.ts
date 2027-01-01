/**
 * Purpose: Pure cross-harness model compatibility and resolution helpers for Folder-per-Partner compilers.
 * Context: Prevents AGY-only slugs from leaking into Claude Code frontmatter and vice versa.
 * Exports/Usage: Export isModelValidForHarness and resolvePartnerHarnessModel for ./claude-code-compiler.ts and ./agy-compiler.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import type { HarnessId, PartnerManifest } from '../contracts.ts';

const CLAUDE_INVALID_MODEL_RE = /^(?:gemini-pro-orchestrator|gemini-(?:4-|3\.|helium\b))/i;
const AGY_INVALID_PREFIX_RE = /^(?:auto|agy|colab|route):?\//i;
const AGY_INVALID_SUFFIX_RE = /\[1m\]$/i;

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function isModelValidForHarness(model: string, harness: HarnessId): boolean {
  const trimmed = nonEmptyTrimmed(model);
  if (!trimmed) {
    return false;
  }
  if (harness === 'claude-code') {
    return !CLAUDE_INVALID_MODEL_RE.test(trimmed);
  }
  return !AGY_INVALID_PREFIX_RE.test(trimmed) && !AGY_INVALID_SUFFIX_RE.test(trimmed);
}

export function resolvePartnerHarnessModel(
  manifest: PartnerManifest,
  harness: HarnessId,
): string | undefined {
  const harnessSpecific = nonEmptyTrimmed(manifest.harnessModels?.[harness]);
  if (harnessSpecific) {
    return harnessSpecific;
  }
  const defaultModel = nonEmptyTrimmed(manifest.defaultModel);
  if (!defaultModel) {
    return undefined;
  }
  if (manifest.defaultHarness === harness || isModelValidForHarness(defaultModel, harness)) {
    return defaultModel;
  }
  return undefined;
}
