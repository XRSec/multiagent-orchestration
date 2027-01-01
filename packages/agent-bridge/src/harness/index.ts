/**
 * Purpose: Public barrel exports for @multiagent/agent-bridge harness transports and adapters.
 * Context: Exposes ACP stdio transport, AGY harness adapter, and Phase 2 Claude Code adapter.
 * Exports/Usage: Import harness primitives from './harness/index.ts'.
 * Prerequisites: Node >= 22.18.0 with erasableSyntaxOnly TypeScript support.
 */
export {
  AcpPermissionGate,
  type AcpPermissionGateOptions,
  type PermissionDenialDiagnostic,
  type PermissionRpcResponse,
  type PermissionTurnEventPayload,
} from './acp-permission-gate.ts';
export {
  AUTO_CANCEL_USER_QUESTION_MESSAGE,
  buildBlockedAcpPermissionOutcome,
  buildBlockedClaudeQuestionDecision,
  buildBlockedElicitationOutcome,
  buildClaudeAutoControlDecision,
  buildUserQuestionDenial,
  resolveUserQuestionPolicy,
  type BlockedUserQuestionPolicy,
} from './user-question-policy.ts';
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
  AGY_NATIVE_FORK_UNSUPPORTED_CODE,
  createNativeForkUnsupportedError,
  detectAgyModelFallback,
  extractAcpMessageId,
  extractResolvedModelId,
  forkAgyAcpSession,
  forkAgyAcpSessionWithMeta,
  parseAgyForkCapabilities,
  type ForkAgyAcpSessionInput,
  type ForkAgyAcpSessionOutcome,
} from './agy-acp-fork.ts';
export {
  AgyAuthError,
  buildAgyTurnErrorPayload,
  extractAgyAuthDiagnostics,
  isTransientAgyAuthRaceError,
  sanitizeAgyAuthText,
  toAgyAuthError,
} from './agy-auth-errors.ts';
export {
  MAX_MCP_CONFIG_BYTES,
  dedupeAgyHttpMcpServers,
  loadNativeAgyHttpMcpServers,
  normalizeMcpServerUrl,
  type DedupeAgyMcpOptions,
  type LoadNativeAgyMcpOptions,
  type NativeAgyHttpMcpServer,
} from './agy-mcp-dedupe.ts';
export {
  ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES,
  SLASH_COMMAND_PATTERN,
  applyAntigravityInlineMediaCap,
  clearClaudeMcpNeedsAuthCache,
  diagnoseAgyExitStorageFull,
  diagnoseAgyTransportErrorStorageFull,
  estimateBase64DecodedBytes,
  isClaudeStreamInterruptedError,
  isNativeSlashCommand,
  type AgyStorageFullDiagnosis,
  type AntigravityInlineMediaCapResult,
} from './agy-media-and-diagnostics.ts';
export {
  AGY_SILENT_EMPTY_STOP_CODE,
  AGY_SILENT_STOP_CONTINUATION_PROMPT,
  createSilentEmptyStopError,
  createSilentStopState,
  isNormalStopReason,
  recordSilentStopPayload,
  shouldAttemptSilentStopRetry,
  shouldFailSilentEmptyStop,
  type AgySilentStopState,
} from './agy-silent-stop-guard.ts';
export {
  ClaudeCodeHarnessAdapter,
  type ClaudeCodeHarnessAdapterOptions,
} from './claude-code-adapter.ts';
export {
  buildClaudeChildEnv,
  buildClaudeCodeSpawnArgs,
  buildClaudeSettingsJson,
  buildControlDecisionEnvelope,
  buildUserPromptEnvelope,
  clampEffortForClaude,
  createStdioClaudeTransport,
  mapPermissionModeToClaudeWire,
  parseClaudeToolIdentity,
  serializeClaudeMcpServers,
  stripAnthropicLogFromEnv,
  type ClaudeCodeSpawnOptions,
  type ClaudeMcpServerEntry,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
} from './claude-code-stdio-transport.ts';
export {
  SESSION_LOGIN_REFUSALS,
  extractClaudeTurnFailure,
  extractStartupFailureReason,
  extractTurnError,
  isSessionLoginRefusalError,
  parseClaudeRateLimitEvent,
  redactClaudeErrorText,
  toClaudeRateLimitNotice,
  unwrapClaude429Wrapper,
  type ParsedClaudeRateLimitEvent,
  type UnwrappedClaude429,
} from './claude-error-and-rate-limit.ts';
export { ClaudeSessionHandle, ClaudeCodeSessionHandle, type ClaudeSessionInit } from './claude-session-handle.ts';
export { ClaudeSystemFrameTracker, type ClaudeBackgroundTaskRecord, type ClaudeSystemNotice } from './claude-system-events.ts';
export { attachLfLineReader, splitLfLines, type LfLineReader } from './lf-line-reader.ts';
export { computeNetworkInterfaceFingerprint, type NetworkInterfacesProvider } from './network-fingerprint.ts';
