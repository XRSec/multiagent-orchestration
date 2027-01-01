/**
 * Purpose: Session-bound tools.* APIs for codemode (skills, allowlisted MCP discovery/calls, Group Blackboard, and managed harnesses).
 * Context: Enforces .mbot/skills/<id>/ path confinement and partner mcpServers allowlists via DefaultMcpLifecycleManager.
 * Exports/Usage: Export createCodemodeToolsApi, InMemoryBlackboardReader, and CodemodeToolsApi types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ../gateway/index.ts.
 */
import type {
  PartnerRuntimeSnapshot,
  PreparedMcpGatewaySession,
  ResolvedSkillGrant,
  RuntimeMcpBinding,
} from '../contracts.ts';
import type { ExternalSkillSource } from '../compiler/skill-projection-helper.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import {
  buildSkillAndMcpTools,
  type CodemodeSkillAndMcpTools,
  type CodemodeSkillReadResult,
  type CodemodeSkillToolInput,
  type McpToolDescriptor,
} from './skill-mcp-tools.ts';
import type { StdioMcpPool } from './stdio-mcp-pool.ts';
import {
  createCodemodeBoardTools,
  InMemoryBlackboardReader,
  type BlackboardCompactResult,
  type BlackboardDigestPatch,
  type BlackboardDigestPrefix,
  type BlackboardDigestRecord,
  type BlackboardDigestScopeType,
  type BlackboardDigestStatus,
  type BlackboardEntry,
  type BlackboardReader,
  type BoardReadAccessContext,
  type CodemodeBoardTools,
  type PeerActivityQueryParams,
} from './board-tools.ts';
import {
  createCodemodeHarnessTools,
  type CodemodeHarnessTools,
  type ManagedHarnessAbortResult,
  type ManagedHarnessContinuationTier,
  type ManagedHarnessListItem,
  type ManagedHarnessMessageResult,
  type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessSteerResult,
  type ManagedHarnessToolBridge,
  type ManagedHarnessWaitSummary,
  type ManagedHarnessWakePolicy,
  type MessageHarnessInput,
  type SpawnHarnessInput,
} from './harness-tools.ts';
import {
  executeReadonlyCli,
  type ReadonlyCliInput,
  type ReadonlyCliResult,
} from './readonly-cli.ts';
import {
  MBOT_CONTROL_FORBIDDEN_CODE,
  createCodemodeControlTools,
  isMbotControlAuthorized,
  type CodemodeControlTools,
  type CreateCodemodeControlToolsOptions,
  type MbotControlAuthInput,
  type MbotControlBridge,
} from './control-tools.ts';
import {
  MBOT_WORKFLOW_FORBIDDEN_CODE,
  SCOUT_WORKFLOW_FORBIDDEN_CODE,
  createCodemodeWorkflowTools,
  type ActivateWorkflowToolInput,
  type AdvanceWorkflowToolInput,
  type CodemodeWorkflowTools,
  type ControlWorkflowToolInput,
  type CreateCodemodeWorkflowToolsOptions,
  type WorkflowControlActionInput,
  type WorkflowRuntimeBridge,
  type WorkflowStageDefInput,
  type WorkflowStageStatusInput,
} from './workflow-tools.ts';
import { createCodemodeDispatchTools, type CodemodeDispatchTools, type GroupDispatchToolBridge } from './dispatch-tools.ts';
import { createCodemodePeerCommsTools, type CodemodePeerCommsTools, type PeerCommsToolBridge } from './peer-comms-tools.ts';
import { describeCodemodeTools, type DescribeCodemodeToolsResult } from './tool-schemas.ts';
import { assertPlainObjectInput, guardReadonlyCliInput } from './input-guards.ts';

export {
  createCodemodeBoardTools, InMemoryBlackboardReader,
  type BlackboardCompactResult, type BlackboardDigestPatch, type BlackboardDigestPrefix,
  type BlackboardDigestRecord, type BlackboardDigestScopeType, type BlackboardDigestStatus,
  type BlackboardEntry, type BlackboardReader, type BoardReadAccessContext,
  type CodemodeBoardTools, type PeerActivityQueryParams,
  createCodemodeHarnessTools,
  type CodemodeHarnessTools, type ManagedHarnessAbortResult, type ManagedHarnessContinuationTier,
  type ManagedHarnessListItem, type ManagedHarnessMessageResult, type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult, type ManagedHarnessSteerResult, type ManagedHarnessToolBridge,
  type ManagedHarnessWaitSummary, type ManagedHarnessWakePolicy, type MessageHarnessInput, type SpawnHarnessInput,
  executeReadonlyCli, type ReadonlyCliInput, type ReadonlyCliResult,
  MBOT_CONTROL_FORBIDDEN_CODE, createCodemodeControlTools, isMbotControlAuthorized,
  type CodemodeControlTools, type CreateCodemodeControlToolsOptions,
  type MbotControlAuthInput, type MbotControlBridge,
  MBOT_WORKFLOW_FORBIDDEN_CODE, SCOUT_WORKFLOW_FORBIDDEN_CODE, createCodemodeWorkflowTools,
  type ActivateWorkflowToolInput, type AdvanceWorkflowToolInput, type CodemodeWorkflowTools,
  type ControlWorkflowToolInput, type CreateCodemodeWorkflowToolsOptions,
  type WorkflowControlActionInput, type WorkflowRuntimeBridge,
  type WorkflowStageDefInput, type WorkflowStageStatusInput,
  createCodemodeDispatchTools, type CodemodeDispatchTools, type GroupDispatchToolBridge,
  createCodemodePeerCommsTools, type CodemodePeerCommsTools, type PeerCommsToolBridge,
  type McpToolDescriptor, type CodemodeSkillToolInput, type CodemodeSkillReadResult,
};

export interface CodemodeToolsApi
  extends CodemodeSkillAndMcpTools, CodemodeBoardTools, CodemodeHarnessTools, CodemodeControlTools, CodemodeWorkflowTools, CodemodeDispatchTools, CodemodePeerCommsTools {
  run_readonly_cmd?(input: {
    command: string;
    args?: readonly string[];
    cwd?: string;
    timeoutMs?: number;
  }): Promise<ReadonlyCliResult>;
  describe_tools?(input?: { names?: readonly string[] }): Promise<DescribeCodemodeToolsResult>;
}

export interface CreateCodemodeToolsApiOptions {
  partnerId: string;
  conversationId: string;
  workspaceRoot: string;
  readonly extraDirs?: readonly string[];
  skillsRootDir?: string;
  privateSkillsDir?: string;
  resolveSkillRoot?: (skill: ResolvedSkillGrant) => string;
  extraSkills?: () => readonly ExternalSkillSource[];
  snapshot: PartnerRuntimeSnapshot;
  preparedMcp?: PreparedMcpGatewaySession;
  stdioPool?: StdioMcpPool;
  resultBucket?: McpToolResultBucket;
  blackboard?: BlackboardReader;
  managedHarnesses?: ManagedHarnessToolBridge;
  mbotControlEnabled?: boolean;
  isManagedChild?: boolean;
  readonly isReadonlyScout?: boolean;
  readonly isCrossConvAuthorized?: boolean;
  readonly currentConversationId?: string;
  readonly currentCwd?: string;
  readonly isMbotControlAuthorized?: boolean;
  readonly resolveConversationCwd?: (conversationId: string) => Promise<string | null> | string | null;
  readonly boardAccessContext?: BoardReadAccessContext;
  controlBridge?: MbotControlBridge;
  readonly workflow?: WorkflowRuntimeBridge;
  readonly dispatchBridge?: GroupDispatchToolBridge;
  readonly peerCommsBridge?: PeerCommsToolBridge;
  mcpCallTimeoutMs?: number;
  customMcpInvoker?: (input: {
    binding: RuntimeMcpBinding;
    tool: string;
    args: Record<string, unknown>;
  }) => Promise<unknown>;
  customMcpLister?: (binding: RuntimeMcpBinding) => Promise<McpToolDescriptor[]>;
}

function buildBoardToolsSection(options: CreateCodemodeToolsApiOptions): CodemodeBoardTools {
  const blackboard = options.blackboard ?? new InMemoryBlackboardReader();
  const controlAuth =
    options.isMbotControlAuthorized ??
    isMbotControlAuthorized({
      partnerId: options.partnerId,
      mbotControlEnabled: options.mbotControlEnabled,
      isManagedChild: options.isManagedChild,
    });
  const isCrossConvAuthorized = options.isCrossConvAuthorized ?? controlAuth;
  return createCodemodeBoardTools(options.conversationId, blackboard, {
    currentConversationId: options.currentConversationId ?? options.conversationId,
    currentCwd: options.currentCwd ?? options.workspaceRoot,
    isMbotControlAuthorized: controlAuth,
    isCrossConvAuthorized,
    ...(options.resolveConversationCwd ? { resolveConversationCwd: options.resolveConversationCwd } : {}),
    ...(options.boardAccessContext ? { accessContext: options.boardAccessContext } : {}),
  });
}

export function createCodemodeToolsApi(options: CreateCodemodeToolsApiOptions): CodemodeToolsApi {
  return {
    ...buildSkillAndMcpTools(options),
    ...buildBoardToolsSection(options),
    ...createCodemodeHarnessTools(options.managedHarnesses),
    ...createCodemodeControlTools({
      partnerId: options.partnerId,
      mbotControlEnabled: options.mbotControlEnabled,
      isManagedChild: options.isManagedChild,
      bridge: options.controlBridge,
    }),
    ...createCodemodeWorkflowTools({
      bridge: options.workflow,
      partnerId: options.partnerId,
      isManagedChild: options.isManagedChild,
      isReadonlyScout: options.isReadonlyScout,
    }),
    ...createCodemodeDispatchTools(options.dispatchBridge),
    ...createCodemodePeerCommsTools(options.peerCommsBridge ?? options.dispatchBridge?.peerComms),
    async run_readonly_cmd(input) {
      const safe = guardReadonlyCliInput(input) as unknown as ReadonlyCliInput;
      return executeReadonlyCli({
        command: safe.command,
        args: safe.args,
        cwd: safe.cwd?.trim() ? safe.cwd : options.workspaceRoot,
        workspaceRoot: options.workspaceRoot,
        ...(options.extraDirs?.length ? { allowedRoots: options.extraDirs } : {}),
        timeoutMs: safe.timeoutMs,
      });
    },
    async describe_tools(input) {
      assertPlainObjectInput('describe_tools', input, { allowUndefined: true });
      return describeCodemodeTools(input);
    },
  };
}
