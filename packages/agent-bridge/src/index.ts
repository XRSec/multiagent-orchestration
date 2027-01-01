/**
 * Purpose: Top-level package barrel and integrated runtime factory for @multiagent/agent-bridge.
 * Context: Wires Folder-per-Partner compilers, MCP warmup relay, normalizer bucket, harness adapters, daemon, and orchestration.
 * Exports/Usage: Re-exports all subsystem modules and exports createPartnerBridgeRuntime.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and sibling barrel modules.
 */
export * from './contracts.ts';
export * from './contracts-launch.ts';
export * from './codemode/index.ts';
export * from './compiler/index.ts';
export { filterAgyToolsForModel, inferAgyModelTierFromModelId, isAgyPlanExecuteModel, syncAgyAgentFilesModelTier, type SyncAgyAgentFilesOptions } from './compiler/agy-compiler.ts';
export {
  collectResolvedSkillEntries,
  materializeSkillsToDir,
  syncClaudePluginSkillsDir,
  type ExternalSkillOrigin,
  type ExternalSkillSource,
  type MaterializeSkillEntry,
} from './compiler/skill-projection-helper.ts';
export * from './gateway/index.ts';
export { detectToolOutputFailure } from './gateway/tool-normalizer.ts';
export * from './harness/index.ts';
export { augmentClaudeSpawnPath, sanitizeClaudeSessionName } from './harness/claude-code-stdio-transport.ts';
export * from './daemon/index.ts';
export * from './orchestration/index.ts';
export * from './broker/index.ts';

import { createPartnerCompiler } from './compiler/index.ts';
import type { HarnessId, PartnerCompiler } from './contracts.ts';
import { DaemonSessionSupervisor } from './daemon/index.ts';
import {
  AgyToolEventNormalizer,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  type RawAcpToolFrame,
} from './gateway/index.ts';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  type AcpTransportFactory,
  type ClaudeStreamTransportFactory,
  type ToolNotificationNormalizer,
} from './harness/index.ts';
import { PartnerOrchestrationHub } from './orchestration/index.ts';

export interface PartnerBridgeRuntimeOptions {
  agyCommand?: string;
  claudeCommand?: string;
  transportFactory?: AcpTransportFactory;
  claudeTransportFactory?: ClaudeStreamTransportFactory;
  maxReplayEvents?: number;
}

export interface PartnerBridgeRuntime {
  compilerRegistry: Record<HarnessId, PartnerCompiler>;
  mcpLifecycle: DefaultMcpLifecycleManager;
  resultBucket: McpToolResultBucket;
  agyAdapter: AgyHarnessAdapter;
  claudeCodeAdapter: ClaudeCodeHarnessAdapter;
  daemon: DaemonSessionSupervisor;
  orchestration: PartnerOrchestrationHub;
}

function createScopedNormalizer(resultBucket: McpToolResultBucket): ToolNotificationNormalizer {
  const normalizers = new Map<string, AgyToolEventNormalizer>();

  const getNormalizer = (allowedServerNames: readonly string[]): AgyToolEventNormalizer => {
    const key = JSON.stringify([...allowedServerNames].sort());
    let normalizer = normalizers.get(key);
    if (!normalizer) {
      normalizer = new AgyToolEventNormalizer({ allowedServerNames, resultBucket });
      normalizers.set(key, normalizer);
    }
    return normalizer;
  };

  return (frame, allowedServerNames) => {
    const toolCallId =
      typeof frame.toolCallId === 'string'
        ? frame.toolCallId
        : typeof frame.id === 'string'
          ? frame.id
          : undefined;
    if (!toolCallId) {
      return undefined;
    }
    const rawName =
      typeof frame.name === 'string'
        ? frame.name
        : typeof frame.toolName === 'string'
          ? frame.toolName
          : undefined;
    const rawFrame: RawAcpToolFrame = {
      ...(frame as unknown as RawAcpToolFrame),
      toolCallId,
      ...(rawName !== undefined ? { name: rawName } : {}),
    };
    return getNormalizer(allowedServerNames).normalize(rawFrame);
  };
}

export function createPartnerBridgeRuntime(
  options: PartnerBridgeRuntimeOptions = {},
): PartnerBridgeRuntime {
  const compilerRegistry: Record<HarnessId, PartnerCompiler> = {
    agy: createPartnerCompiler('agy'),
    'claude-code': createPartnerCompiler('claude-code'),
  };
  const resultBucket = new McpToolResultBucket();
  const mcpLifecycle = new DefaultMcpLifecycleManager({
    onMcpToolResult: (entry) => {
      resultBucket.record(entry);
    },
  });
  const agyAdapter = new AgyHarnessAdapter({
    agyCommand: options.agyCommand,
    mcpLifecycleManager: mcpLifecycle,
    transportFactory: options.transportFactory,
    normalizeToolFrame: createScopedNormalizer(resultBucket),
    maxReplayEvents: options.maxReplayEvents,
  });
  const claudeCodeAdapter = new ClaudeCodeHarnessAdapter({
    claudeCommand: options.claudeCommand,
    mcpLifecycleManager: mcpLifecycle,
    resultBucket,
    transportFactory: options.claudeTransportFactory,
    maxReplayEvents: options.maxReplayEvents,
  });
  const daemon = new DaemonSessionSupervisor();
  const orchestration = new PartnerOrchestrationHub();

  return {
    compilerRegistry,
    mcpLifecycle,
    resultBucket,
    agyAdapter,
    claudeCodeAdapter,
    daemon,
    orchestration,
  };
}
