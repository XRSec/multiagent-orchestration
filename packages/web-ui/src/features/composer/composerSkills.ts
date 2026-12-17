/**
 * Purpose: Pure DOM-free inline `/` skill palette detection, filtering, replacement, and submission extraction helpers.
 * Context: Powers Pillar 3 inline `/skill` autocomplete in ComposerBar and HeroComposer, plus source badge labels in Capabilities Hub.
 * Exports/Usage: Export formatSkillSourceBadge, detectInlineSlashQuery, filterSlashPaletteEntries, replaceInlineSlashQuery, extractRequestedSkillsFromText, and mergeAvailableComposerSkills.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, and ./composerModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { CapabilitySkillRecord, DiscoveredSkillSource, DiscoveredSkillSummary } from '../../types/index.ts';
import { filterSlashCommands, type SlashCommandItem } from './composerModel.ts';

export const MAX_REQUESTED_SKILLS = 12;

const SKILL_SOURCE_KEY_MAP: Record<DiscoveredSkillSource, `composer:skillSource.${DiscoveredSkillSource}`> = {
  'gemini-native': 'composer:skillSource.gemini-native',
  workspace: 'composer:skillSource.workspace',
  mbot: 'composer:skillSource.mbot',
  'bot-pool': 'composer:skillSource.bot-pool',
  partner: 'composer:skillSource.partner',
};

const SLASH_QUERY_BODY_RE = /^[a-zA-Z0-9._-]*$/;
const INLINE_SKILL_TOKEN_RE = /(?:^|\s)\/([a-zA-Z0-9._-]+)/g;

export interface InlineSlashQueryMatch {
  readonly triggerIndex: number;
  readonly endIndex: number;
  readonly query: string;
  readonly isStartOfInput: boolean;
}

export type SlashPaletteFlatItem =
  | { readonly kind: 'command'; readonly command: SlashCommandItem }
  | { readonly kind: 'skill'; readonly skill: DiscoveredSkillSummary };

export interface FilteredSlashPaletteEntries {
  readonly commands: SlashCommandItem[];
  readonly skills: DiscoveredSkillSummary[];
  readonly flatItems: SlashPaletteFlatItem[];
}

export function formatSkillSourceBadge(source: DiscoveredSkillSource): string {
  const key = SKILL_SOURCE_KEY_MAP[source];
  return key ? i18n.t(key) : source;
}

export function detectInlineSlashQuery(text: string, cursorPos: number): InlineSlashQueryMatch | null {
  if (cursorPos < 1 || cursorPos > text.length) return null;
  if (text[cursorPos] === '/') return null;

  let start = cursorPos - 1;
  while (start >= 0 && !/\s/.test(text[start])) {
    start -= 1;
  }
  const triggerIndex = start + 1;
  if (triggerIndex >= cursorPos || text[triggerIndex] !== '/') return null;

  const query = text.slice(triggerIndex + 1, cursorPos);
  if (!SLASH_QUERY_BODY_RE.test(query)) return null;

  return {
    triggerIndex,
    endIndex: cursorPos,
    query,
    isStartOfInput: triggerIndex === 0,
  };
}

function skillMatchesQuery(skill: DiscoveredSkillSummary, needle: string): boolean {
  if (!needle) return true;
  return (
    skill.id.toLowerCase().includes(needle) ||
    skill.name.toLowerCase().includes(needle) ||
    skill.description.toLowerCase().includes(needle)
  );
}

export function filterSlashPaletteEntries(
  query: string,
  isStartOfInput: boolean,
  commands: readonly SlashCommandItem[],
  skills: readonly DiscoveredSkillSummary[],
): FilteredSlashPaletteEntries {
  const needle = query.trim().toLowerCase();
  const matchedCommands = isStartOfInput ? filterSlashCommands(commands, needle) : [];
  const matchedSkills = skills.filter((skill) => skillMatchesQuery(skill, needle));
  const flatItems: SlashPaletteFlatItem[] = [
    ...matchedCommands.map((command): SlashPaletteFlatItem => ({ kind: 'command', command })),
    ...matchedSkills.map((skill): SlashPaletteFlatItem => ({ kind: 'skill', skill })),
  ];
  return { commands: matchedCommands, skills: matchedSkills, flatItems };
}

export function replaceInlineSlashQuery(
  text: string,
  match: InlineSlashQueryMatch,
  skillId: string,
): { nextText: string; nextCursorPos: number } {
  const prefix = text.slice(0, match.triggerIndex);
  const suffix = text.slice(match.endIndex);
  const inserted = `/${skillId} `;
  const normalizedSuffix = suffix.startsWith(' ') ? suffix.slice(1) : suffix;
  return {
    nextText: `${prefix}${inserted}${normalizedSuffix}`,
    nextCursorPos: prefix.length + inserted.length,
  };
}

function stripFencedAndInlineCode(text: string): string {
  const withoutClosedFences = text.replace(
    /(^|\n)[ \t]*(```+|~~~+)[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)/g,
    '$1 ',
  );
  const withoutUnclosedFences = withoutClosedFences.replace(/(^|\n)[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*$/g, '$1 ');
  return withoutUnclosedFences.replace(/(`+)[\s\S]*?\1/g, ' ');
}

function resolveAvailableSkillToken(rawToken: string, available: ReadonlySet<string>): string | null {
  if (available.has(rawToken)) return rawToken;
  const trimmed = rawToken.replace(/[.,;:!?]+$/, '');
  return trimmed && available.has(trimmed) ? trimmed : null;
}

export function extractRequestedSkillsFromText(
  text: string,
  availableSkillIds: ReadonlySet<string> | readonly string[],
): string[] {
  if (!text) return [];
  const available = availableSkillIds instanceof Set ? availableSkillIds : new Set(availableSkillIds);
  if (available.size === 0) return [];

  const cleaned = stripFencedAndInlineCode(text);
  const seen = new Set<string>();
  const result: string[] = [];
  INLINE_SKILL_TOKEN_RE.lastIndex = 0;

  for (const match of cleaned.matchAll(INLINE_SKILL_TOKEN_RE)) {
    const rawToken = match[1];
    const matchIndex = match.index ?? 0;
    const nextChar = cleaned[matchIndex + match[0].length];
    if (!rawToken || nextChar === '/') continue;

    const resolved = resolveAvailableSkillToken(rawToken, available);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    result.push(resolved);
    if (result.length >= MAX_REQUESTED_SKILLS) break;
  }
  return result;
}

export function mergeAvailableComposerSkills(
  discoveredSkills: readonly DiscoveredSkillSummary[],
  capabilitySkills: readonly CapabilitySkillRecord[],
): DiscoveredSkillSummary[] {
  const seenIds = new Set(discoveredSkills.map((s) => s.id));
  const merged = [...discoveredSkills];
  for (const skill of capabilitySkills) {
    if (seenIds.has(skill.id)) continue;
    seenIds.add(skill.id);
    merged.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: 'mbot',
      sourceDir: `.mbot/skills/${skill.id}`,
      skillMdPath: `.mbot/skills/${skill.id}/SKILL.md`,
      disableModelInvocation: false,
      imported: true,
    });
  }
  return merged;
}

export function formatSkillDisplayTitle(skill: Pick<DiscoveredSkillSummary, 'id' | 'name'>): string {
  const name = skill.name.trim();
  if (name && name.toLowerCase() !== skill.id.toLowerCase()) return name;
  return skill.id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || skill.id;
}

export function removeInlineSkillFromDraft(text: string, skillId: string): string {
  if (!text || !skillId) return text;
  const escaped = skillId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\s)\\/${escaped}(?=$|[\\s.,;:!?])`, 'g');
  return text
    .replace(re, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^ +/gm, '')
    .trim();
}
