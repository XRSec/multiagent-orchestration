/**
 * Purpose: Public barrel exports for @multiagent/agent-bridge harness transports and adapters.
 * Context: Exposes ACP stdio transport, AGY harness adapter, and Phase 2 Claude Code adapter.
 * Exports/Usage: Import harness primitives from './harness/index.ts'.
 * Prerequisites: Node >= 22.18.0 with erasableSyntaxOnly TypeScript support.
 */
export {
  AcpPermissionGate,
  type AcpPermissionGateOptions,
  type PermissionRpcResponse,
  type PermissionTurnEventPayload,
} from './acp-permission-gate.ts';
export {
  AcpRpcError,
  buildAgyAcpSpawnArgs,
  createStdioAcpTransport,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
  type AgyAcpSpawnOptions,
  type JsonRpcNotification,
  type JsonRpcRequest,
} from './acp-stdio-transport.ts';
export {
  AgyHarnessAdapter,
  defaultNormalizeToolFrame,
  type AgyHarnessAdapterOptions,
  type ToolNotificationNormalizer,
} from './agy-adapter.ts';
export {
  ClaudeCodeHarnessAdapter,
  type ClaudeCodeHarnessAdapterOptions,
} from './claude-code-adapter.ts';
export {
  buildClaudeCodeSpawnArgs,
  buildClaudeSettingsJson,
  buildControlDecisionEnvelope,
  buildUserPromptEnvelope,
  clampEffortForClaude,
  createStdioClaudeTransport,
  mapPermissionModeToClaudeWire,
  parseClaudeToolIdentity,
  serializeClaudeMcpServers,
  type ClaudeCodeSpawnOptions,
  type ClaudeMcpServerEntry,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
} from './claude-code-stdio-transport.ts';
