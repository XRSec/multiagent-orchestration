/**
 * Purpose: Barrel entry point for the mbot-runtime Meta-MCP server and restricted codemode sandbox.
 * Context: Exposes sandbox execution, session-bound tools.* APIs, blackboard/harness tools, and MbotRuntimeMcpServer.
 * Exports/Usage: Re-export symbols from ./sandbox.ts, ./board-tools.ts, ./harness-tools.ts, ./control-tools.ts, ./workflow-tools.ts, ./tools-api.ts, ./mbot-runtime-server.ts, and ./stdio-mcp-pool.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */
export {
  executeCodemode,
  type CodemodeExecutionResult,
  type CodemodeSandboxOptions,
} from './sandbox.ts';
export {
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
  type CodemodeBoardTools,
  type PeerActivityQueryParams,
} from './board-tools.ts';
export {
  DEFAULT_WAIT_HARNESS_CHUNK_MS,
  MAX_SAFE_WAIT_HARNESS_CHUNK_MS,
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
export {
  MBOT_CONTROL_FORBIDDEN_CODE,
  createCodemodeControlTools,
  isMbotControlAuthorized,
  type CodemodeControlTools,
  type CreateCodemodeControlToolsOptions,
  type MbotControlAuthInput,
  type MbotControlBridge,
} from './control-tools.ts';
export {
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
export {
  DISPATCH_INVALID_INPUT_CODE,
  DISPATCH_UNAVAILABLE_CODE,
  createCodemodeDispatchTools,
  type AcquireVerifyLockInput,
  type AnswerWorkerInput,
  type AskLeadInput,
  type CodemodeDispatchTools,
  type DispatchDeliveryMode,
  type DispatchHarnessOption,
  type DispatchJobInput,
  type DispatchJobMode,
  type DispatchWakePolicy,
  type GroupDispatchToolBridge,
  type ManageJobAction,
  type ManageJobInput,
  type ReleaseVerifyLockInput,
  type ReleaseVerifyLockResult,
  type ReplyLeadInput,
  type ReplyLeadStatus,
  type VerifyLockHolderInfo,
  type VerifyLockResult,
} from './dispatch-tools.ts';
export {
  DEFAULT_PEER_COMMS_TIMEOUT_MS,
  MAX_PEER_COMMS_TIMEOUT_MS,
  PEER_COMMS_INVALID_INPUT_CODE,
  PEER_COMMS_UNAVAILABLE_CODE,
  createCodemodePeerCommsTools,
  type CodemodePeerCommsTools,
  type DispatchCrossConversationInput,
  type ListPeersInput,
  type ListPeersScope,
  type PeerCommsToolBridge,
  type PeerDeliveryMode,
  type SendToPeerInput,
} from './peer-comms-tools.ts';
export {
  createCodemodeToolsApi,
  type CodemodeToolsApi,
  type CreateCodemodeToolsApiOptions,
  type McpToolDescriptor,
} from './tools-api.ts';
export {
  CODEMODE_TOOL_DESCRIPTOR,
  DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
  MBOT_CODEMODE_TOOL_DESCRIPTOR,
  MBOT_RUNTIME_TOOL_NAME,
  MbotRuntimeMcpServer,
  type MbotRuntimeHttpRequestOptions,
  type MbotRuntimeMcpServerOptions,
  type MissingSessionResolver,
} from './mbot-runtime-server.ts';
export {
  executeReadonlyCli,
  validateReadonlyCliCommand,
  type ReadonlyCliInput,
  type ReadonlyCliResult,
  type ValidatedReadonlyCliCommand,
} from './readonly-cli.ts';
export {
  StdioMcpPool,
  type StdioMcpPoolOptions,
  type StdioMcpToolDescriptor,
} from './stdio-mcp-pool.ts';
export {
  SELF_EXEC_BLOCKED_CODE,
  SelfExecBlockedError,
  assertNotSelfExecMcpCommand,
  isSelfExecMcpCommand,
  type McpSelfExecHostContext,
} from './mcp-self-exec-guard.ts';
export {
  CODEMODE_TOOL_SCHEMAS,
  CURATION_TOOL_SCHEMAS,
  MBOT_CONTROL_TOOL_SCHEMAS,
  describeCodemodeTools,
  getCodemodeToolReturnHint,
  type CodemodeToolSchemaEntry,
  type DescribeCodemodeToolsInput,
  type DescribeCodemodeToolsResult,
} from './tool-schemas.ts';
export {
  attachSchemaHintToError,
  assertPlainObjectInput,
  guardBoardAffairsPatchInput,
  guardBoardDigestPatchInput,
  guardCurationInput,
  guardReadonlyCliInput,
} from './input-guards.ts';
export * from './curation-tools.ts';
