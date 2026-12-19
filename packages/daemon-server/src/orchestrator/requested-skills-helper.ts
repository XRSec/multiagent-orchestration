/**
 * Purpose: Per-turn requested skill parsing, zero-pollution runtime materialization, and <requested_skills> prompt anchoring.
 * Context: Resolves explicit requestedSkills + inline /<id> tokens without mutating partner manifests or host skill directories.
 * Exports/Usage: Export extractRequestedSkillTokensFromText, mergeRequestedSkillIds, prepareTurnRequestedSkills, appendRequestedSkillsBlock.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../capabilities/index.ts.
 */
import fsSync from 'node:fs';
import path from 'node:path';
import { materializeSkillsToDir, resolvePartnerRuntimeAgyDir, type ExternalSkillSource } from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import { resolveRequestedSkillEntries, type DiscoveredSkillSummary } from '../capabilities/index.ts';
import { normalizeCanonicalThreadId } from './runtime-mcp-host.ts';

export const MAX_REQUESTED_SKILLS = 12;

const INLINE_SKILL_TOKEN_RE = /(?:^|\s)\/([a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,118}[a-zA-Z0-9])?)(?=$|\s|[,.;:!?)\]"'])/g;

export interface PrepareTurnRequestedSkillsOptions {
  readonly explicitIds?: readonly string[];
  readonly messageText: string;
  readonly cwd: string;
  readonly stateDir: string;
  readonly partnerDir?: string;
  readonly runtimeAgyDir?: string;
  readonly compiledClaudePluginDir?: string;
  readonly hostHomeDir?: string;
}

export interface PrepareTurnRequestedSkillsResult {
  readonly skillIds: string[];
  readonly resolvedEntries: DiscoveredSkillSummary[];
  readonly promptBlock: string;
}

function stripCodeSpans(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

function pushUniqueSkillId(target: string[], seen: Set<string>, rawId: string): void {
  if (target.length >= MAX_REQUESTED_SKILLS) return;
  const id = rawId.trim();
  if (!id || id.length > 120 || id.includes('..') || seen.has(id)) return;
  seen.add(id);
  target.push(id);
}

export function extractRequestedSkillTokensFromText(text: string): string[] {
  if (!text) return [];
  const cleaned = stripCodeSpans(text);
  const tokens: string[] = [];
  const seen = new Set<string>();
  INLINE_SKILL_TOKEN_RE.lastIndex = 0;
  let match = INLINE_SKILL_TOKEN_RE.exec(cleaned);
  while (match) {
    pushUniqueSkillId(tokens, seen, match[1]);
    if (tokens.length >= MAX_REQUESTED_SKILLS) break;
    match = INLINE_SKILL_TOKEN_RE.exec(cleaned);
  }
  return tokens;
}

export function mergeRequestedSkillIds(
  explicitIds: readonly string[] | undefined,
  messageText: string,
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const rawId of explicitIds ?? []) {
    pushUniqueSkillId(merged, seen, rawId);
  }
  for (const token of extractRequestedSkillTokensFromText(messageText)) {
    pushUniqueSkillId(merged, seen, token);
  }
  return merged;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildRequestedSkillsBlock(entries: readonly DiscoveredSkillSummary[]): string {
  if (entries.length === 0) return '';
  const lines = entries.map((entry) => {
    const id = escapeXmlAttr(entry.id);
    const desc = escapeXmlAttr(entry.description);
    const skillPath = escapeXmlAttr(entry.skillMdPath);
    return `  <skill id="${id}" description="${desc}" path="${skillPath}" />`;
  });
  return `<requested_skills>\n${lines.join('\n')}\n</requested_skills>`;
}

export function appendRequestedSkillsBlock(text: string, block: string): string {
  const trimmedBlock = block.trim();
  if (!trimmedBlock) return text;
  return text ? `${text}\n\n${trimmedBlock}` : trimmedBlock;
}

export async function prepareTurnRequestedSkills(
  opts: PrepareTurnRequestedSkillsOptions,
): Promise<PrepareTurnRequestedSkillsResult> {
  const skillIds = mergeRequestedSkillIds(opts.explicitIds, opts.messageText);
  if (skillIds.length === 0) {
    return { skillIds: [], resolvedEntries: [], promptBlock: '' };
  }
  const resolvedEntries = resolveRequestedSkillEntries(skillIds, {
    cwd: opts.cwd,
    stateDir: opts.stateDir,
    ...(opts.partnerDir ? { partnerDir: opts.partnerDir } : {}),
    ...(opts.hostHomeDir !== undefined ? { hostHomeDir: opts.hostHomeDir } : {}),
  });
  if (resolvedEntries.length === 0) {
    return { skillIds, resolvedEntries: [], promptBlock: '' };
  }
  const materializeInput = resolvedEntries.map((entry) => ({ id: entry.id, sourceDir: entry.sourceDir }));
  if (opts.runtimeAgyDir?.trim()) {
    await materializeSkillsToDir(path.join(opts.runtimeAgyDir.trim(), '.agents', 'skills'), materializeInput);
  }
  if (opts.compiledClaudePluginDir?.trim() && fsSync.existsSync(opts.compiledClaudePluginDir.trim())) {
    await materializeSkillsToDir(path.join(opts.compiledClaudePluginDir.trim(), 'skills'), materializeInput);
  }
  return {
    skillIds,
    resolvedEntries,
    promptBlock: buildRequestedSkillsBlock(resolvedEntries),
  };
}

export function buildRuntimeSkillScopeKey(
  conversationId: string,
  partnerId: string,
  threadId?: string | null,
): string {
  const tid = normalizeCanonicalThreadId(threadId);
  return tid ? `${conversationId}::thread:${tid}::${partnerId}` : `${conversationId}::${partnerId}`;
}

export async function prepareCoordinatorMemberRequestedSkills(input: {
  readonly sessionPool: {
    readonly stateDir: string;
    readonly registry: {
      resolvePartnerDir(partnerId: string): string | undefined;
      readonly runtimeAgyDir: string;
      readonly compiledRootDir?: string;
    };
    readonly runtimeMcpHost: {
      setTurnRequestedSkills(scopeKey: string, skills: readonly ExternalSkillSource[]): void;
    };
  };
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly explicitIds?: readonly string[];
  readonly messageText: string;
}): Promise<PrepareTurnRequestedSkillsResult> {
  const partnerDir = input.sessionPool.registry.resolvePartnerDir(input.partnerId);
  const compiledRoot =
    input.sessionPool.registry.compiledRootDir ?? path.join(path.resolve(input.cwd), '.bridge', 'compiled-partners');
  const compiledClaudePluginDir =
    input.harness === 'claude-code' ? path.join(compiledRoot, 'claude-plugins', input.partnerId) : undefined;
  const result = await prepareTurnRequestedSkills({
    explicitIds: input.explicitIds,
    messageText: input.messageText,
    cwd: input.cwd,
    stateDir: input.sessionPool.stateDir,
    partnerDir,
    runtimeAgyDir: resolvePartnerRuntimeAgyDir(input.sessionPool.registry.runtimeAgyDir, input.partnerId),
    compiledClaudePluginDir,
  });
  input.sessionPool.runtimeMcpHost.setTurnRequestedSkills(
    buildRuntimeSkillScopeKey(input.conversationId, input.partnerId, input.threadId),
    result.resolvedEntries,
  );
  return result;
}
