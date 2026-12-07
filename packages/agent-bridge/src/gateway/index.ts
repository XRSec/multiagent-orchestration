/**
 * Purpose: Barrel exports for @multiagent/agent-bridge MCP warmup and ACP tool normalization.
 * Context: Provides unified gateway imports for Daemon, HarnessAdapter, and partner runtimes.
 * Exports/Usage: Re-exports DefaultMcpLifecycleManager, AgyToolEventNormalizer, McpToolResultBucket, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and sibling gateway modules.
 */
export {
  DefaultMcpLifecycleManager,
  isLoopbackHttpUrl,
  type DefaultMcpLifecycleManagerOptions,
  type McpToolResultEntry,
  type PreparePartnerSessionOptions,
} from './mcp-warmup.ts';

export {
  AgyToolEventNormalizer,
  McpToolResultBucket,
  canonicalizeJson,
  type AgyToolEventNormalizerOptions,
  type RawAcpToolFrame,
  type UnallowedMcpCallInfo,
} from './tool-normalizer.ts';
