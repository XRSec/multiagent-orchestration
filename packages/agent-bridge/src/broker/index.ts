/**
 * Purpose: Barrel exports for the detached SessionRunnerBroker subsystem.
 * Context: Exposes broker protocol types, managed session slot, server, client, and detached launcher.
 * Exports/Usage: Import broker classes and helpers via '@multiagent/agent-bridge' or './broker/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */
export {
  BROKER_PROTOCOL_VERSION,
  DEFAULT_REPLAY_BUFFER_CAPACITY,
  MAX_UNIX_SOCKET_PATH_BYTES,
  resolveBrokerPaths,
  type BrokerAttachResult,
  type BrokerControlFrame,
  type BrokerDiscoveryRecord,
  type BrokerEventFrame,
  type BrokerPermissionEvent,
  type BrokerPingResult,
  type BrokerRequestFrame,
  type BrokerResolvedPaths,
  type BrokerResponseFrame,
  type BrokerSessionDescriptor,
  type BrokerSessionState,
  type BrokerStateFrame,
} from './protocol.ts';
export {
  ManagedBrokerSession,
  type BrokerSessionSubscriber,
  type ManagedBrokerSessionInit,
} from './session-slot.ts';
export {
  SessionRunnerBrokerServer,
  type SessionRunnerBrokerServerOptions,
} from './broker-server.ts';
export {
  BrokerSessionHandle,
  type BrokerRpcCaller,
} from './session-handle.ts';
export {
  BROKER_LIVE_UNREACHABLE_CODE,
  BrokerLiveUnreachableError,
  SessionRunnerBrokerClient,
  ensureSessionRunnerBroker,
  isPidAlive,
  readBrokerDiscoveryRecord,
  tryConnectExistingBrokerWithRetry,
  type AttachSessionResult,
  type EnsureBrokerOptions,
  type TryConnectExistingBrokerResult,
} from './broker-client.ts';
