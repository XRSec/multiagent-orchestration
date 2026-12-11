/**
 * Purpose: Compute-Lease Byte-0 system prompt compiler, static Group Blackboard contract, and harness subagent binding.
 * Context: Shared by AGY and Claude Code compilers to emit deterministic SOUL + contract + skills + subagent directives.
 * Exports/Usage: Export GROUP_BLACKBOARD_CONTRACT_LINES, GROUP_BLACKBOARD_CONTRACT, buildHarnessSubagentBindingBlock, compileByteZeroSystemPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessId, ResolvedSkillGrant } from '../contracts.ts';

export const GROUP_BLACKBOARD_CONTRACT_LINES = [
  '[Group Blackboard Contract]',
  '1. Use `codemode` `tools.board_page` / `tools.board_search` to inspect shared context before acting.',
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

export function buildHarnessSubagentBindingBlock(
  harness: HarnessId,
  delegatesTo?: readonly string[],
): string {
  if (harness === 'agy') {
    const staticAgents = (delegatesTo ?? []).map((id) => id.trim()).filter(Boolean);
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
  return [
    '<harness_subagent_binding harness="claude-code">',
    'Dispatch subagents exclusively via native `Agent` (`subagent_type: "lo-scout" | "lo-worker" | "lo-gate" | "lo-implementer" | "lo-verifier" | "lo-integrator" | "lo-investigator"`) + `SendMessage`, even if `SOUL.md` uses AGY `define_subagent` or `invoke_subagent` terminology.',
    '</harness_subagent_binding>',
  ].join('\n');
}

export async function compileByteZeroSystemPrompt(input: {
  soulMarkdown: string;
  resolvedSkills: readonly ResolvedSkillGrant[];
  harness?: HarnessId;
  allowedNativeTools?: readonly string[];
  delegatesTo?: readonly string[];
}): Promise<string> {
  const sections: string[] = [
    input.soulMarkdown.trimEnd(),
    GROUP_BLACKBOARD_CONTRACT,
  ];

  const sortedSkills = [...input.resolvedSkills].sort((a, b) => a.name.localeCompare(b.name));
  const pinnedSkills = sortedSkills.filter((skill) => skill.pinned === true);
  const unpinnedSkills = sortedSkills.filter((skill) => skill.pinned !== true);

  if (pinnedSkills.length > 0) {
    const pinnedBlocks: string[] = ['## Pinned Skills'];
    for (const skill of pinnedSkills) {
      const skillBody = await fs.readFile(path.join(skill.sourceDir, 'SKILL.md'), 'utf8');
      pinnedBlocks.push(`### ${skill.name} [sha256:${skill.contentSha256}]\n${skillBody.trim()}`);
    }
    sections.push(pinnedBlocks.join('\n\n'));
  }

  if (unpinnedSkills.length > 0) {
    const indexLines = ['## Available Skills (load via codemode `tools.load_skill({ id })`)'];
    for (const skill of unpinnedSkills) {
      const desc = (skill.description ?? 'No description').replace(/\s+/g, ' ').trim();
      indexLines.push(`${skill.name}: ${desc} [sha256:${skill.contentSha256}]`);
    }
    sections.push(indexLines.join('\n'));
  }

  if (input.harness && input.allowedNativeTools && hasSubagentOrchestrationTools(input.allowedNativeTools)) {
    sections.push(buildHarnessSubagentBindingBlock(input.harness, input.delegatesTo));
  }

  return `${sections.join('\n\n')}\n`;
}
