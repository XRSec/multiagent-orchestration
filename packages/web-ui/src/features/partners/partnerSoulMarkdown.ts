/**
 * Purpose: Lightweight zero-dependency SOUL.md parser, partner search filter, and launch-spec resolver.
 * Context: Powers PartnerSoulDrawer, PartnerCard, and PartnersView without external Markdown libraries.
 * Exports/Usage: Export filterPartners, resolvePartnerLaunchSpec, parseSoulMarkdown, tokenizeSoulInline, and types.
 * Prerequisites: ../../components/ui/index.ts and ../../types/index.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type { HarnessId, ModelTier, RegisteredPartnerRecord } from '../../types/index.ts';

export type PartnerHarnessFilter = 'all' | HarnessId;

export interface PartnerLaunchSpec {
  isDefaultAgent: boolean;
  modeLabel: string;
  detailLabel: string;
  harnessLabel: string;
  modelTierLabel: string;
  modelTierTone: BadgeTone;
  modelName: string | null;
}

export interface SoulInlineToken {
  kind: 'text' | 'code' | 'strong';
  value: string;
}

export type SoulBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'hr' };

export const MODEL_TIER_TONE: Record<ModelTier, BadgeTone> = {
  pro: 'thinking',
  flash: 'info',
  flash_lite: 'ok',
  inherit: 'outline',
};

export const MODEL_TIER_LABEL: Record<ModelTier, string> = {
  pro: 'pro',
  flash: 'flash',
  flash_lite: 'flash-lite',
  inherit: 'inherit',
};

export function resolvePartnerLaunchSpec(partner: RegisteredPartnerRecord): PartnerLaunchSpec {
  const isDefaultAgent =
    Boolean(partner.useDefaultAgent) ||
    partner.partnerId === 'default' ||
    partner.partnerId === 'default-agy' ||
    partner.partnerId === 'default-claude';
  const agentSlug = partner.agentSlug?.trim() || partner.partnerId;
  const modeLabel = isDefaultAgent ? 'MBot' : `--agent ${agentSlug}`;
  const detailLabel = isDefaultAgent ? i18n.t('partners:card.defaultPartnerDetailLabel') : `--agent ${agentSlug}`;
  const harnessLabel = partner.defaultHarness === 'claude-code' ? 'Claude Code' : 'Antigravity';
  const modelName = partner.model && partner.model.trim().length > 0 ? partner.model.trim() : null;

  return {
    isDefaultAgent,
    modeLabel,
    detailLabel,
    harnessLabel,
    modelTierLabel: MODEL_TIER_LABEL[partner.modelTier],
    modelTierTone: MODEL_TIER_TONE[partner.modelTier],
    modelName,
  };
}

export function filterPartners(
  partners: readonly RegisteredPartnerRecord[],
  query: string,
  harnessFilter: PartnerHarnessFilter,
): RegisteredPartnerRecord[] {
  const normalizedQuery = query.trim().toLowerCase();
  return partners.filter((partner) => {
    if (harnessFilter !== 'all' && partner.defaultHarness !== harnessFilter) {
      return false;
    }
    if (!normalizedQuery) return true;
    const searchable = [
      partner.name,
      partner.partnerId,
      partner.description,
      partner.agentSlug ?? '',
      partner.modelTier,
      ...partner.allowedTools,
      ...partner.skills,
      ...partner.mcpServers,
    ]
      .join(' ')
      .toLowerCase();
    return searchable.includes(normalizedQuery);
  });
}

export function tokenizeSoulInline(text: string): SoulInlineToken[] {
  const tokens: SoulInlineToken[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let cursor = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      tokens.push({ kind: 'text', value: text.slice(cursor, index) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', value: raw.slice(1, -1) });
    } else {
      tokens.push({ kind: 'strong', value: raw.slice(2, -2) });
    }
    cursor = index + raw.length;
  }

  if (cursor < text.length) {
    tokens.push({ kind: 'text', value: text.slice(cursor) });
  }
  return tokens.length > 0 ? tokens : [{ kind: 'text', value: text }];
}

function consumeCodeFence(lines: readonly string[], startIndex: number): { block: SoulBlock; nextIndex: number } {
  const fenceHeader = lines[startIndex].trim();
  const lang = fenceHeader.slice(3).trim();
  const codeLines: string[] = [];
  let idx = startIndex + 1;
  while (idx < lines.length && !lines[idx].trim().startsWith('```')) {
    codeLines.push(lines[idx]);
    idx += 1;
  }
  return {
    block: { kind: 'code', lang, code: codeLines.join('\n') },
    nextIndex: idx < lines.length ? idx + 1 : idx,
  };
}

function consumeListBlock(
  lines: readonly string[],
  startIndex: number,
  ordered: boolean,
): { block: SoulBlock; nextIndex: number } {
  const items: string[] = [];
  const matcher = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
  let idx = startIndex;
  while (idx < lines.length) {
    const matched = matcher.exec(lines[idx]);
    if (!matched) break;
    items.push(matched[1].trim());
    idx += 1;
  }
  return {
    block: ordered ? { kind: 'ol', items } : { kind: 'ul', items },
    nextIndex: idx,
  };
}

function consumeQuoteBlock(lines: readonly string[], startIndex: number): { block: SoulBlock; nextIndex: number } {
  const quoteLines: string[] = [];
  let idx = startIndex;
  while (idx < lines.length && /^\s*>\s?/.test(lines[idx])) {
    quoteLines.push(lines[idx].replace(/^\s*>\s?/, '').trim());
    idx += 1;
  }
  return { block: { kind: 'quote', lines: quoteLines }, nextIndex: idx };
}

function isSpecialLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('```') ||
    /^#{1,6}\s+/.test(trimmed) ||
    /^([-*_])\1{2,}$/.test(trimmed) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    /^\s*>\s?/.test(line)
  );
}

function parseSingleSoulBlock(lines: readonly string[], idx: number): { block: SoulBlock; nextIndex: number } {
  const rawLine = lines[idx];
  const trimmed = rawLine.trim();
  if (trimmed.startsWith('```')) return consumeCodeFence(lines, idx);

  const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
  if (headingMatch) {
    const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
    return { block: { kind: 'heading', level, text: headingMatch[2].trim() }, nextIndex: idx + 1 };
  }
  if (/^([-*_])\1{2,}$/.test(trimmed)) return { block: { kind: 'hr' }, nextIndex: idx + 1 };
  if (/^\s*[-*+]\s+/.test(rawLine)) return consumeListBlock(lines, idx, false);
  if (/^\s*\d+\.\s+/.test(rawLine)) return consumeListBlock(lines, idx, true);
  if (/^\s*>\s?/.test(rawLine)) return consumeQuoteBlock(lines, idx);

  const paragraphLines: string[] = [trimmed];
  let cursor = idx + 1;
  while (cursor < lines.length && !isSpecialLine(lines[cursor])) {
    paragraphLines.push(lines[cursor].trim());
    cursor += 1;
  }
  return { block: { kind: 'paragraph', text: paragraphLines.join(' ') }, nextIndex: cursor };
}

export function parseSoulMarkdown(markdown: string): SoulBlock[] {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const blocks: SoulBlock[] = [];
  let idx = 0;

  while (idx < lines.length) {
    if (!lines[idx].trim()) {
      idx += 1;
      continue;
    }
    const { block, nextIndex } = parseSingleSoulBlock(lines, idx);
    blocks.push(block);
    idx = nextIndex;
  }

  return blocks;
}
