/**
 * Purpose: Wire protocol types, discovery record schema, and NDJSON frame helpers for SessionRunnerBroker.
 * Context: Defines control frames and macOS-safe dual Unix-socket / loopback TCP discovery paths.
 * Exports/Usage: Export BrokerDiscoveryRecord, BrokerSessionDescriptor, BrokerControlFrame, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../contracts.ts.
 */
import type net from 'node:net';
import path from 'node:path';
import type {
  AgyForkCapabilities,
  AgyModelFallbackNotice,
  HarnessId,
  HarnessLaunchCommand,
  NormalizedTurnEvent,
  PartnerRuntimeSnapshot,
  UserQuestionPolicy,
} from '../contracts.ts';

export const BROKER_PROTOCOL_VERSION = '1';
export const DEFAULT_REPLAY_BUFFER_CAPACITY = 2_000;
export const MAX_UNIX_SOCKET_PATH_BYTES = 92;

export type BrokerSessionState = 'starting' | 'idle' | 'running' | 'closed';

export type BrokerPermissionEvent = Extract<
  NormalizedTurnEvent,
  { kind: 'permission_requested' }
>;

export interface BrokerDiscoveryRecord {
  pid: number;
  socketPath?: string;
  host: string;
  port: number;
  token: string;
  startedAt: string;
  version: string;
}

export interface BrokerSessionDescriptor {
  daemonSessionId: string;
  externalSessionId?: string;
  partnerId: string;
  harness: HarnessId;
  cwd: string;
  state: BrokerSessionState;
  snapshot: PartnerRuntimeSnapshot;
  launchCommand?: HarnessLaunchCommand;
  forkCapabilities?: AgyForkCapabilities;
  modelFallbackNotice?: AgyModelFallbackNotice;
  userQuestionPolicy?: UserQuestionPolicy;
  lastSeq: number;
  activeTurnId: string | null;
  pendingPermissions: readonly BrokerPermissionEvent[];
}

export interface BrokerRequestFrame {
  kind: 'req';
  id: string;
  method: string;
  params?: unknown;
}

export interface BrokerResponseFrame {
  kind: 'res';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface BrokerEventFrame {
  kind: 'event';
  daemonSessionId: string;
  event: NormalizedTurnEvent;
}

export interface BrokerStateFrame {
  kind: 'state';
  daemonSessionId: string;
  state: BrokerSessionState;
  externalSessionId?: string;
}

export type BrokerControlFrame =
  | BrokerRequestFrame
  | BrokerResponseFrame
  | BrokerEventFrame
  | BrokerStateFrame;

export interface BrokerAttachResult {
  descriptor: BrokerSessionDescriptor;
  currentTurnEvents: readonly NormalizedTurnEvent[];
}

export interface BrokerPingResult {
  ok: true;
  pid: number;
  startedAt: string;
  sessionCount: number;
  version: string;
}

export interface BrokerResolvedPaths {
  stateDir: string;
  discoveryFilePath: string;
  socketPath?: string;
}

export function resolveBrokerPaths(stateDir: string): BrokerResolvedPaths {
  const absStateDir = path.resolve(stateDir);
  const discoveryFilePath = path.join(absStateDir, 'broker.json');
  const candidateSock = path.join(absStateDir, 'broker.sock');
  const socketPath =
    Buffer.byteLength(candidateSock, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES
      ? candidateSock
      : undefined;
  return {
    stateDir: absStateDir,
    discoveryFilePath,
    ...(socketPath ? { socketPath } : {}),
  };
}

export function writeNdjsonFrame(socket: net.Socket, frame: BrokerControlFrame): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify(frame)}\n`, 'utf8');
}

export function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
