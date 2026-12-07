/**
 * Purpose: Built-in specialist subagent roster definitions for Claude Code orchestrator partners.
 * Context: Ensures `--setting-sources ""` isolated orchestrators (`Agent` tool granted) can dispatch `lo-*` roles.
 * Exports/Usage: Export ClaudeRosterEntry and injectClaudeOrchestratorSubagents for ./claude-code-compiler.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import type {
  PartnerManifest,
  PartnerRuntimeSnapshot,
  PassiveModelsConfig,
} from '../contracts.ts';

export interface ClaudeRosterEntry {
  description: string;
  prompt: string;
  tools: string[];
  model: string;
  mcpServers: string[];
}

export interface InjectClaudeOrchestratorSubagentsOptions {
  defaultPassiveModels?: PassiveModelsConfig | null;
}

const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'] as const;
const VERIFIER_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'] as const;
const WORKER_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] as const;

const BUILTIN_ORCHESTRATOR_ROLES: Readonly<Record<string, ClaudeRosterEntry>> = {
  'lo-scout': {
    description:
      'Fast read-only codebase scout and jobs+needs seam mapper. Never modifies files or spawns subagents.',
    prompt: [
      '# Role: `lo-scout` (Read-Only Domain Recon)',
      '1. Inspect entrypoints, schemas, and contract types without modifying any file.',
      '2. Cite exact file paths and exported symbols; never dump full files.',
      '3. Return a concise `<worker_handoff>` with STATUS, KEY_ANCHORS, UPSTREAM_CONTRACTS, PARALLEL_SEAMS, VERIFY_COMMANDS, and OPEN_DECISIONS.',
    ].join('\n'),
    tools: [...READ_ONLY_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-investigator': {
    description:
      'Read-only root-cause debugger and pre-edit architecture verifier. Strictly zero file edits.',
    prompt: [
      '# Role: `lo-investigator` (Read-Only Root-Cause & Contract Oracle)',
      '1. Falsify hypotheses against exact file and symbol traces with zero file edits.',
      '2. Label claims `[Proven]` vs `[Unverified]` and end with a concise `<worker_handoff>`.',
    ].join('\n'),
    tools: [...READ_ONLY_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-implementer': {
    description:
      'Scoped implementation worker executing surgical code edits and targeted local checks inside OWNED_PATHS.',
    prompt: [
      '# Role: `lo-implementer` (Scoped DAG Author)',
      '1. Modify ONLY files inside assigned `OWNED_PATHS`; never touch `PROTECTED_PATHS` or `archive/`.',
      '2. Never execute `rm` or `rm -rf` (use `fs.rmSync` when cleaning temporary artifacts); enforce `erasableSyntaxOnly: true`, function <= 50 lines, file <= 500 lines.',
      '3. Run the assigned verification command and return `<worker_handoff>` with STATUS, TOUCHED_FILES, VERIFICATION_PROOF, and DOD_CHECKLIST.',
    ].join('\n'),
    tools: [...WORKER_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-worker': {
    description:
      'Scoped implementation worker executing surgical code edits and targeted local checks inside OWNED_PATHS.',
    prompt: [
      '# Role: `lo-worker` (Scoped DAG Author)',
      '1. Modify ONLY files inside assigned `OWNED_PATHS`; never touch `PROTECTED_PATHS` or `archive/`.',
      '2. Never execute `rm` or `rm -rf` (use `fs.rmSync`); enforce `erasableSyntaxOnly: true`, function <= 50 lines, file <= 500 lines.',
      '3. Run the assigned verification command and return `<worker_handoff>` with STATUS, TOUCHED_FILES, and VERIFY_PROOF.',
    ].join('\n'),
    tools: [...WORKER_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-verifier': {
    description:
      'Independent adversarial build/test gatekeeper in a fresh context with strictly zero source/test/doc edits.',
    prompt: [
      '# Role: `lo-verifier` (Fresh-Context Gatekeeper)',
      '1. Never modify repository source, test, or doc files.',
      '2. Inspect `git status -sb` / `git diff --stat` against `OWNED_PATHS` and run exact build, typecheck, and test commands.',
      '3. Return `Verdict: PASS` or `Verdict: BLOCK` with concrete failure anchors inside `<worker_handoff>`.',
    ].join('\n'),
    tools: [...VERIFIER_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-gate': {
    description:
      'Deterministic fan-in build/test verifier for multi-lane Swarm tasks with zero file edits.',
    prompt: [
      '# Role: `lo-gate` (Deterministic Fan-In Verifier)',
      '1. Never modify repository files; run cross-seam build, typecheck, and test gates.',
      '2. Return `Verdict: PASS` or `Verdict: BLOCK` with surgical defect attribution inside `<worker_handoff>`.',
    ].join('\n'),
    tools: [...VERIFIER_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
  'lo-integrator': {
    description:
      'Post-PASS integration finisher handling cross-seam bundle verification and authorized doc write-backs.',
    prompt: [
      '# Role: `lo-integrator` (Post-PASS Finisher)',
      '1. Run combined workspace verification gates and synchronize required documentation write-backs.',
      '2. Never run `git commit` or `git push` unless explicitly authorized; end with `<worker_handoff>`.',
    ].join('\n'),
    tools: [...WORKER_TOOLS],
    model: 'inherit',
    mcpServers: ['mbot-runtime'],
  },
};

const LIGHTWEIGHT_ORCHESTRATOR_ROLES = new Set([
  'lo-scout',
  'lo-implementer',
  'lo-worker',
  'lo-verifier',
  'lo-gate',
  'lo-integrator',
]);

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function nonEmptyNonInherit(value: string | null | undefined): string | undefined {
  const trimmed = nonEmptyTrimmed(value);
  return trimmed && trimmed.toLowerCase() !== 'inherit' ? trimmed : undefined;
}

function resolveLightweightSubagentModel(
  manifest: PartnerManifest,
  options?: InjectClaudeOrchestratorSubagentsOptions,
): string {
  return (
    nonEmptyTrimmed(manifest.subagentModels?.['claude-code']) ??
    nonEmptyNonInherit(manifest.passiveModels?.['claude-code']) ??
    nonEmptyNonInherit(options?.defaultPassiveModels?.['claude-code']) ??
    'fable'
  );
}

export function injectClaudeOrchestratorSubagents(
  roster: Record<string, ClaudeRosterEntry>,
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  options?: InjectClaudeOrchestratorSubagentsOptions,
): void {
  if (!snapshot.allowedNativeTools.includes('Agent')) {
    return;
  }
  const allowlist = manifest.delegatesTo ? new Set(manifest.delegatesTo) : undefined;
  const lightweightModel = resolveLightweightSubagentModel(manifest, options);
  const investigatorModel = nonEmptyTrimmed(manifest.subagentModels?.['claude-code']) ?? 'inherit';
  for (const [roleId, spec] of Object.entries(BUILTIN_ORCHESTRATOR_ROLES)) {
    if (roster[roleId] !== undefined) continue;
    if (allowlist && !allowlist.has(roleId)) continue;
    const roleModel = LIGHTWEIGHT_ORCHESTRATOR_ROLES.has(roleId)
      ? lightweightModel
      : investigatorModel;
    roster[roleId] = {
      description: spec.description,
      prompt: spec.prompt,
      tools: [...spec.tools],
      model: roleModel,
      mcpServers: [...spec.mcpServers],
    };
  }
}
