/**
 * Purpose: Barrel entry point and factory for Folder-per-Partner loading, snapshots, and compilers.
 * Context: Provides a single import surface for AGY and Claude Code partner compilers.
 * Exports/Usage: Re-exports loader helpers, AgyPartnerCompiler, ClaudeCodePartnerCompiler, and createPartnerCompiler.
 * Prerequisites: Node >= 22.18.0 and sibling modules ./loader.ts, ./agy-compiler.ts, ./claude-code-compiler.ts.
 */
import { createHash } from 'node:crypto';
import type { CompiledPartnerArtifact, HarnessId, PartnerCompiler } from '../contracts.ts';
import { AgyPartnerCompiler } from './agy-compiler.ts';
import { ClaudeCodePartnerCompiler } from './claude-code-compiler.ts';

export {
  extractCleanSoulBody,
  hasRuntimeEpochDrifted,
  loadPartnerSourceBundle,
  resolvePartnerRuntimeSnapshot,
  type ResolvePartnerRuntimeSnapshotInput,
} from './loader.ts';
export {
  AgyPartnerCompiler,
  buildSubagentDispatchSpec,
  pruneStaleRuntimeAgyAgents,
  resolveAgyDelegatedAgents,
  resolvePartnerRuntimeAgyDir,
} from './agy-compiler.ts';
export { ClaudeCodePartnerCompiler } from './claude-code-compiler.ts';
export {
  buildHarnessSubagentBindingBlock,
  compileByteZeroSystemPrompt,
  GROUP_BLACKBOARD_CONTRACT,
  GROUP_BLACKBOARD_CONTRACT_LINES,
  hasSubagentOrchestrationTools,
} from './compute-lease.ts';
export {
  isModelValidForHarness,
  resolvePartnerHarnessModel,
} from './model-resolver.ts';
export {
  mapNativeToolName,
  mapNativeToolsForHarness,
  type MapNativeToolsOptions,
} from './tool-name-mapper.ts';

export function createDefaultBuiltInArtifact(input: {
  partnerId: string;
  harness: HarnessId;
  harnessModel?: string;
  snapshotSha?: string;
  useDefaultAgent?: boolean;
}): CompiledPartnerArtifact {
  const rawId = input.partnerId.trim();
  if (!rawId) throw new Error('partnerId must be a non-empty string for built-in partner artifacts');
  const partnerId = rawId === 'default-agy' || rawId === 'default-claude' ? 'default' : rawId;
  const useDefaultAgent = input.useDefaultAgent ?? partnerId === 'default';
  const model = input.harnessModel?.trim() || undefined;
  const sha = input.snapshotSha ?? createHash('sha256')
    .update(JSON.stringify({ partnerId, harness: input.harness, model: model ?? null, useDefaultAgent }))
    .digest('hex');
  return {
    partnerId,
    harness: input.harness,
    ...(model !== undefined ? { harnessModel: model } : {}),
    useDefaultAgent,
    compiledFilePath: '',
    compiledSkillsDir: '',
    subagentSpec: {
      typeName: partnerId,
      description: `Built-in ${input.harness} partner (${partnerId})`,
      systemPrompt: '',
      model: 'inherit',
      enableWriteTools: true,
      enableMcpTools: true,
    },
    snapshot: {
      partnerId,
      harness: input.harness,
      soulSha256: sha,
      allowedNativeTools: [],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: sha,
      createdAt: new Date().toISOString(),
    },
  };
}

export function createPartnerCompiler(harness: HarnessId): PartnerCompiler {
  switch (harness) {
    case 'agy':
      return new AgyPartnerCompiler();
    case 'claude-code':
      return new ClaudeCodePartnerCompiler();
    default: {
      const exhaustive: never = harness;
      throw new Error(`Unsupported partner compiler harness: ${String(exhaustive)}`);
    }
  }
}
