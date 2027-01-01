/**
 * Purpose: Compute-Lease Byte-0 system prompt compiler, static Group Blackboard contract, and harness subagent binding.
 * Context: Shared by AGY and Claude Code compilers to emit deterministic SOUL + contract + skills + subagent directives.
 * Exports/Usage: Export GROUP_BLACKBOARD_CONTRACT_LINES, GROUP_BLACKBOARD_CONTRACT, buildHarnessSubagentBindingBlock, compileByteZeroSystemPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessId, ResolvedSkillGrant } from '../contracts.ts';
import {
  assemblePartitionedPrompt,
  computePromptBuiltGen,
  finalizePromptForWire,
  PromptBuildGenerationCache,
  splitAtPromptCacheBoundary,
} from './prompt-cache-boundary.ts';
import { formatAvailableSkillsIndex, partitionSkillsByPinning } from './skill-projection-helper.ts';

export const GROUP_BLACKBOARD_CONTRACT_LINES = [
  '[Group Blackboard Contract]',
  '1. Use `mbot_codemode` `tools.board_page` / `tools.board_search` to inspect shared context before acting.',
  '2. Use `tools.board_raw({ entrySeq })` only when full verbatim entry content is required.',
  '3. Use `tools.list_skills()` / `tools.load_skill({ id })` for unpinned skills and `tools.call_mcp({ server, tool, arguments })` for allowlisted MCP tools.',
  '4. Cite entrySeq or sha256 when referencing board or skill artifacts, and never bypass allowlists.',
] as const;

export const GROUP_BLACKBOARD_CONTRACT = GROUP_BLACKBOARD_CONTRACT_LINES.join('\n');

const SUBAGENT_ORCHESTRATION_TOOLS = new Set([
  'define_subagent',
  'invoke_subagent',
  'Agent',
  'Task',
]);

export function hasSubagentOrchestrationTools(tools: readonly string[]): boolean {
  return tools.some((tool) => SUBAGENT_ORCHESTRATION_TOOLS.has(tool));
}

function normalizeUniqueDelegates(delegatesTo: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of delegatesTo ?? []) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function buildHarnessSubagentBindingBlock(
  harness: HarnessId,
  delegatesTo?: readonly string[],
): string {
  const staticAgents = normalizeUniqueDelegates(delegatesTo);
  if (harness === 'agy') {
    if (staticAgents.length > 0) {
      const quotedIds = staticAgents.map((id) => `"${id}"`).join(', ');
      return [
        '<harness_subagent_binding harness="agy">',
        `Dispatch precompiled static subagents directly via native \`invoke_subagent({ TypeName: "<id>", Model: "flash" })\` using allowed TypeName IDs (${quotedIds}; reserve \`inherit\` for complex architecture or math proofs), even if \`SOUL.md\` mentions Claude \`Agent\` or \`Task\`. Do not call \`define_subagent\` when an allowlisted static subagent matches.`,
        '</harness_subagent_binding>',
      ].join('\n');
    }
    return [
      '<harness_subagent_binding harness="agy">',
      'Dispatch subagents exclusively via native `define_subagent` + `invoke_subagent` (pass `model: "flash"` by default for scouts, workers, verifiers, and integrators; reserve `inherit` for complex architecture or math proofs), even if `SOUL.md` mentions Claude `Agent` or `Task`.',
      '</harness_subagent_binding>',
    ].join('\n');
  }
  if (staticAgents.length > 0) {
    const unionIds = staticAgents.map((id) => `"${id}"`).join(' | ');
    return [
      '<harness_subagent_binding harness="claude-code">',
      `Dispatch subagents exclusively via native \`Agent\` (\`subagent_type: ${unionIds}\`) + \`SendMessage\`, even if \`SOUL.md\` uses AGY \`define_subagent\` or \`invoke_subagent\` terminology.`,
      '</harness_subagent_binding>',
    ].join('\n');
  }
  return [
    '<harness_subagent_binding harness="claude-code">',
    'Use native `Agent` and `SendMessage` only with registered subagent types.',
    '</harness_subagent_binding>',
  ].join('\n');
}

const ASK_QUESTION_TOOLS = new Set(['ask_question', 'AskUserQuestion']);

export function hasAskQuestionTool(tools: readonly string[] | undefined): boolean {
  return Boolean(tools?.some((tool) => ASK_QUESTION_TOOLS.has(tool)));
}

export function buildHarnessExecutionGuidanceBlock(
  harness: HarnessId | undefined,
  allowedNativeTools?: readonly string[],
): string | undefined {
  if (!harness) return undefined;
  const canAsk = hasAskQuestionTool(allowedNativeTools);
  if (harness === 'claude-code') {
    const lines = [
      '<harness_execution_guidance harness="claude-code">',
      '1. Batch independent read-only tool calls (`Read`, `Grep`, `Glob`) in parallel within a single turn instead of serial one-by-one turns.',
      '2. Avoid tight `Bash` `sleep`/polling loops for long-running commands; prefer bounded waits or single deterministic verification commands.',
    ];
    if (canAsk) {
      lines.push(
        '3. Reserve `AskUserQuestion` strictly for owner red lines, irreversible external actions, or genuine preference ambiguity not resolved by existing policy; when you do need to present 2–4 discrete owner choices, invoke `AskUserQuestion` in-turn instead of ending with a plain-text question (if deferred, call `ToolSearch("select:AskUserQuestion")` first).',
      );
    }
    lines.push('</harness_execution_guidance>');
    return lines.join('\n');
  }
  if (!canAsk) return undefined;
  return [
    '<harness_execution_guidance harness="agy">',
    'Reserve `ask_question` strictly for owner red lines, irreversible external actions, or genuine preference ambiguity not resolved by existing policy; when you do need to present 2–4 discrete owner choices, invoke `ask_question` in-turn instead of ending with a plain-text question.',
    '</harness_execution_guidance>',
  ].join('\n');
}

export interface CompileByteZeroSystemPromptInput {
  readonly soulMarkdown: string;
  readonly resolvedSkills: readonly ResolvedSkillGrant[];
  readonly harness?: HarnessId;
  readonly allowedNativeTools?: readonly string[];
  readonly delegatesTo?: readonly string[];
  readonly extraStaticSections?: readonly string[];
  readonly volatileSections?: readonly string[];
  readonly generationCache?: PromptBuildGenerationCache;
  readonly includeBoundaryMarker?: boolean;
}

export interface CompiledSystemPromptResult {
  readonly systemPrompt: string;
  readonly partitionedPrompt: string;
  readonly staticPrefix: string;
  readonly volatileTail: string;
  readonly staticPrefixSha256: string;
  readonly builtGen: string;
  readonly cacheHit: boolean;
}

const defaultPromptBuildGenerationCache = new PromptBuildGenerationCache();

function normalizeDelegatesForKey(
  harness: HarnessId | undefined,
  delegatesTo: readonly string[] | undefined,
  hasOrchestration: boolean,
): string[] {
  if (!hasOrchestration || !harness) return [];
  return normalizeUniqueDelegates(delegatesTo);
}

async function buildPinnedSkillsSection(
  pinnedSkills: readonly ResolvedSkillGrant[],
): Promise<string | undefined> {
  if (pinnedSkills.length === 0) return undefined;
  const pinnedBlocks: string[] = ['## Pinned Skills'];
  for (const skill of pinnedSkills) {
    const skillBody = await fs.readFile(path.join(skill.sourceDir, 'SKILL.md'), 'utf8');
    pinnedBlocks.push(`### ${skill.name} [sha256:${skill.contentSha256}]\n${skillBody.trim()}`);
  }
  return pinnedBlocks.join('\n\n');
}

async function buildStaticPromptPrefix(
  input: CompileByteZeroSystemPromptInput,
  pinnedSkills: readonly ResolvedSkillGrant[],
  hasOrchestration: boolean,
): Promise<string> {
  const staticSections: string[] = [
    input.soulMarkdown.trimEnd(),
    GROUP_BLACKBOARD_CONTRACT,
  ];
  const pinnedBlock = await buildPinnedSkillsSection(pinnedSkills);
  if (pinnedBlock) staticSections.push(pinnedBlock);
  if (hasOrchestration && input.harness) {
    staticSections.push(buildHarnessSubagentBindingBlock(input.harness, input.delegatesTo));
  }
  const executionGuidance = buildHarnessExecutionGuidanceBlock(input.harness, input.allowedNativeTools);
  if (executionGuidance) {
    staticSections.push(executionGuidance);
  }
  for (const extra of input.extraStaticSections ?? []) {
    if (extra.trim().length > 0) staticSections.push(extra.trimEnd());
  }
  return staticSections.filter((s) => s.trim().length > 0).join('\n\n');
}

function collectVolatilePromptSections(
  unpinnedSkills: readonly ResolvedSkillGrant[],
  extraVolatileSections?: readonly string[],
): string[] {
  const volatileSections: string[] = [];
  const availableSkillsBlock = formatAvailableSkillsIndex(unpinnedSkills);
  if (availableSkillsBlock) volatileSections.push(availableSkillsBlock);
  for (const extra of extraVolatileSections ?? []) {
    if (extra.trim().length > 0) volatileSections.push(extra.trimEnd());
  }
  return volatileSections;
}

function buildStaticFingerprintInput(
  input: CompileByteZeroSystemPromptInput,
  pinnedSkills: readonly ResolvedSkillGrant[],
  hasOrchestration: boolean,
): Record<string, unknown> {
  return {
    soulMarkdown: input.soulMarkdown.trimEnd(),
    groupBlackboardContract: GROUP_BLACKBOARD_CONTRACT,
    pinnedSkills: pinnedSkills.map((s) => ({ name: s.name, contentSha256: s.contentSha256 })),
    harnessBinding: hasOrchestration
      ? { harness: input.harness, delegatesTo: normalizeDelegatesForKey(input.harness, input.delegatesTo, true) }
      : null,
    harnessExecutionGuidance: buildHarnessExecutionGuidanceBlock(input.harness, input.allowedNativeTools) ?? null,
    extraStaticSections: (input.extraStaticSections ?? []).map((s) => s.trimEnd()).filter((s) => s.trim().length > 0),
  };
}

export async function compilePartitionedSystemPrompt(
  input: CompileByteZeroSystemPromptInput,
): Promise<CompiledSystemPromptResult> {
  const { pinned: pinnedSkills, unpinned: unpinnedSkills } = partitionSkillsByPinning(input.resolvedSkills);
  const hasOrchestration = Boolean(
    input.harness && input.allowedNativeTools && hasSubagentOrchestrationTools(input.allowedNativeTools),
  );
  const builtGen = computePromptBuiltGen(buildStaticFingerprintInput(input, pinnedSkills, hasOrchestration));
  const cache = input.generationCache ?? defaultPromptBuildGenerationCache;
  const { entry, hit } = await cache.getOrComputeAsync(builtGen, () =>
    buildStaticPromptPrefix(input, pinnedSkills, hasOrchestration),
  );

  const partitionedPrompt = assemblePartitionedPrompt({
    staticSections: entry.staticPrefix ? [entry.staticPrefix] : [],
    volatileSections: collectVolatilePromptSections(unpinnedSkills, input.volatileSections),
  });
  const systemPrompt = finalizePromptForWire(partitionedPrompt);
  const split = splitAtPromptCacheBoundary(partitionedPrompt);
  return {
    systemPrompt,
    partitionedPrompt,
    staticPrefix: entry.staticPrefix,
    volatileTail: split.volatileTail,
    staticPrefixSha256: entry.staticPrefixSha256,
    builtGen: entry.builtGen,
    cacheHit: hit,
  };
}

export async function compileByteZeroSystemPrompt(
  input: CompileByteZeroSystemPromptInput,
): Promise<string> {
  const compiled = await compilePartitionedSystemPrompt(input);
  return input.includeBoundaryMarker ? compiled.partitionedPrompt : compiled.systemPrompt;
}
