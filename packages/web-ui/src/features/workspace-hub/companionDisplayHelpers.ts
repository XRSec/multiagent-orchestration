/**
 * Purpose: Pure display & normalization helpers for Companion Distiller entries (dedup summary, structured intent tags, relative path folding, distill mode).
 * Context: Shared by ExpertCompanionSection.tsx and CompanionSubagentView.tsx; zero DOM/React dependencies for direct node:test coverage.
 * Exports/Usage: Export COMPANION_FILES_FOLD_LIMIT, normalizeCompanionTouchedFiles, parseStructuredIntentTags, resolveIntentTagBadgeTone, resolveCompanionEntryDisplay, and resolveCompanionDistillMode.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../api/expertRuntimeClient.ts, ../../components/ui/index.ts, ../../types/index.ts.
 */
import type { CompanionDistillMode } from '../../api/expertRuntimeClient.ts';
import type { BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type { ConversationCompanionEntry, ConversationRecord } from '../../types/index.ts';

export const COMPANION_FILES_FOLD_LIMIT = 6;

export type StructuredIntentTone = 'goal' | 'pref' | 'risk' | 'next' | 'default';

export interface StructuredIntentTag {
  readonly label: string;
  readonly text: string;
  readonly tone: StructuredIntentTone;
}

export interface CompanionEntryDisplayModel {
  readonly fact: string | null;
  readonly fallbackSummary: string | null;
  readonly intentTags: readonly StructuredIntentTag[];
  readonly touchedFiles: readonly string[];
}

const INTENT_LABEL_META: Record<string, { readonly tone: StructuredIntentTone; readonly key: string }> = {
  目标: { tone: 'goal', key: 'workspace:expert.intentGoal' }, // i18n-ignore
  隐含偏好: { tone: 'pref', key: 'workspace:expert.intentPref' }, // i18n-ignore
  遗留风险: { tone: 'risk', key: 'workspace:expert.intentRisk' }, // i18n-ignore
  预测下步: { tone: 'next', key: 'workspace:expert.intentNext' }, // i18n-ignore
};

const STRUCTURED_INTENT_SEGMENT_RE = /^(目标|隐含偏好|遗留风险|预测下步)\s*[:：]\s*(.*)$/; // i18n-ignore

function normalizeSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function normalizeCwdPrefix(cwd: string | null | undefined): string {
  if (!cwd) return '';
  const trimmed = normalizeSlashes(cwd.trim());
  if (!trimmed || trimmed === '/') return '';
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

function normalizeSingleTouchedFile(rawFile: string, cwdPrefix: string): string {
  let pathStr = normalizeSlashes(rawFile.trim());
  if (!pathStr) return '';
  if (cwdPrefix) {
    if (pathStr === cwdPrefix) {
      pathStr = '.';
    } else if (pathStr.startsWith(`${cwdPrefix}/`)) {
      pathStr = pathStr.slice(cwdPrefix.length + 1);
    }
  }
  while (pathStr.startsWith('./') && pathStr.length > 2) {
    pathStr = pathStr.slice(2);
  }
  return pathStr;
}

export function normalizeCompanionTouchedFiles(
  files: readonly string[],
  cwd?: string | null,
): string[] {
  const cwdPrefix = normalizeCwdPrefix(cwd);
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawFile of files) {
    const clean = normalizeSingleTouchedFile(rawFile, cwdPrefix);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

export function parseStructuredIntentTags(
  inferredIntent: string | null | undefined,
): StructuredIntentTag[] {
  const trimmed = (inferredIntent ?? '').trim();
  if (!trimmed) return [];

  const segments = trimmed.split('|').map((s) => s.trim()).filter(Boolean);
  const hasStructuredPrefix = segments.some((seg) => STRUCTURED_INTENT_SEGMENT_RE.test(seg));
  if (!hasStructuredPrefix) {
    return [{ label: i18n.t('workspace:expert.intentInferred'), text: trimmed, tone: 'default' }];
  }

  const tags: StructuredIntentTag[] = [];
  for (const segment of segments) {
    const match = STRUCTURED_INTENT_SEGMENT_RE.exec(segment);
    if (match) {
      const rawLabel = match[1]!;
      const text = (match[2] ?? '').trim();
      if (text) {
        const meta = INTENT_LABEL_META[rawLabel];
        tags.push({
          label: meta ? i18n.t(meta.key as never) : rawLabel,
          text,
          tone: meta?.tone ?? 'default',
        });
      }
      continue;
    }
    if (tags.length > 0) {
      const prev = tags[tags.length - 1]!;
      tags[tags.length - 1] = { ...prev, text: `${prev.text} | ${segment}` };
    }
  }

  return tags.length > 0 ? tags : [{ label: i18n.t('workspace:expert.intentInferred'), text: trimmed, tone: 'default' }];
}

export function resolveIntentTagBadgeTone(tone: StructuredIntentTone): BadgeTone {
  switch (tone) {
    case 'goal':
      return 'accent';
    case 'pref':
      return 'thinking';
    case 'risk':
      return 'warn';
    case 'next':
      return 'ok';
    case 'default':
      return 'neutral';
  }
}

export function resolveCompanionEntryDisplay(
  entry: Pick<ConversationCompanionEntry, 'fact' | 'summary' | 'inferredIntent' | 'touchedFiles'>,
  cwd?: string | null,
): CompanionEntryDisplayModel {
  const factText = (entry.fact ?? '').trim();
  const summaryText = entry.summary.trim();
  const fact = factText.length > 0 ? factText : null;
  const fallbackSummary = fact === null && summaryText.length > 0 ? summaryText : null;
  return {
    fact,
    fallbackSummary,
    intentTags: parseStructuredIntentTags(entry.inferredIntent),
    touchedFiles: normalizeCompanionTouchedFiles(entry.touchedFiles, cwd),
  };
}

export function resolveCompanionDistillMode(input: {
  readonly explicitMode?: CompanionDistillMode;
  readonly companionActive?: boolean;
  readonly companionDistillMode?: unknown;
  readonly conversation?: Pick<ConversationRecord, 'meta'> | null;
}): CompanionDistillMode {
  if (input.explicitMode === 'auto' || input.explicitMode === 'off') {
    return input.explicitMode;
  }
  if (input.companionDistillMode === 'auto' || input.companionDistillMode === 'off') {
    return input.companionDistillMode;
  }
  const metaMode = input.conversation?.meta?.distillMode;
  if (metaMode === 'auto' || metaMode === 'off') {
    return metaMode;
  }
  const origin = input.conversation?.meta?.origin;
  if ((origin === 'api' || origin === 'mcp' || origin === 'routine' || origin === 'system') && !input.companionActive) {
    return 'off';
  }
  return 'auto';
}
