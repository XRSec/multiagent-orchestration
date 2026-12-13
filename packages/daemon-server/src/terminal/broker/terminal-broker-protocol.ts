/**
 * Purpose: Wire protocol types, discovery descriptor schema, constant-time auth, and NDJSON frame helpers for terminal-worker broker.
 * Context: Models MBot's SessionRunnerBroker protocol for restart-surviving PTY sessions over UDS (0600) or loopback TCP.
 * Exports/Usage: Export TERMINAL_BROKER_PROTOCOL_VERSION, TerminalBrokerDescriptor, frames, event codecs, and path/auth helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:net, node:path, ../../contracts-terminal.ts, ../pty-manager.ts.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type net from 'node:net';
import path from 'node:path';
import type { TerminalProgressState, TerminalSessionInfo } from '../../contracts-terminal.ts';
import type { TerminalSessionEvent } from '../pty-manager.ts';

export const TERMINAL_BROKER_PROTOCOL_VERSION = '1';
export const TERMINAL_BROKER_DESCRIPTOR_FILE = 'terminal-broker.json';
export const TERMINAL_BROKER_SOCKET_FILE = 'terminal-broker.sock';
export const TERMINAL_BROKER_SPAWN_LOCK_FILE = 'terminal-broker.spawn.lock';
export const MAX_UNIX_SOCKET_PATH_BYTES = 92;

export interface TerminalBrokerDescriptor {
  readonly version: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly socketPath?: string;
  readonly token: string;
  readonly startedAt: string;
}

export interface TerminalBrokerResolvedPaths {
  readonly stateDir: string;
  readonly descriptorFilePath: string;
  readonly socketPath?: string;
  readonly spawnLockPath: string;
}

export interface TerminalBrokerPingResult {
  readonly ok: true;
  readonly pid: number;
  readonly startedAt: string;
  readonly sessionCount: number;
  readonly version: string;
}

export interface TerminalBrokerAttachResult {
  readonly session: TerminalSessionInfo;
  readonly replayBase64: string;
}

export type TerminalBrokerSerializedEvent =
  | { readonly type: 'data'; readonly dataBase64: string }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: number | null; readonly exitedAt: string }
  | { readonly type: 'title'; readonly title: string }
  | { readonly type: 'cwd'; readonly cwd: string }
  | { readonly type: 'progress'; readonly progress: TerminalProgressState }
  | { readonly type: 'restarted'; readonly session: TerminalSessionInfo }
  | { readonly type: 'error'; readonly code: string; readonly message: string };

export interface TerminalBrokerRequestFrame {
  readonly kind: 'req';
  readonly id: string;
  readonly method: string;
  readonly params?: unknown;
}

export interface TerminalBrokerResponseFrame {
  readonly kind: 'res';
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly code?: string;
  readonly status?: number;
}

export interface TerminalBrokerEventFrame {
  readonly kind: 'event';
  readonly terminalId: string;
  readonly event: TerminalBrokerSerializedEvent;
}

export type TerminalBrokerControlFrame =
  | TerminalBrokerRequestFrame
  | TerminalBrokerResponseFrame
  | TerminalBrokerEventFrame;

export function resolveTerminalBrokerPaths(stateDir: string): TerminalBrokerResolvedPaths {
  const absStateDir = path.resolve(stateDir);
  const descriptorFilePath = path.join(absStateDir, TERMINAL_BROKER_DESCRIPTOR_FILE);
  const spawnLockPath = path.join(absStateDir, TERMINAL_BROKER_SPAWN_LOCK_FILE);
  const candidateSock = path.join(absStateDir, TERMINAL_BROKER_SOCKET_FILE);
  const socketPath =
    Buffer.byteLength(candidateSock, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES
      ? candidateSock
      : undefined;
  return {
    stateDir: absStateDir,
    descriptorFilePath,
    spawnLockPath,
    ...(socketPath ? { socketPath } : {}),
  };
}

export function verifyBrokerToken(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || expected.length === 0) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

export function serializeTerminalSessionEvent(event: TerminalSessionEvent): TerminalBrokerSerializedEvent {
  if (event.type === 'data') {
    return { type: 'data', dataBase64: event.chunk.toString('base64') };
  }
  return event;
}

export function deserializeTerminalSessionEvent(raw: TerminalBrokerSerializedEvent): TerminalSessionEvent {
  if (raw.type === 'data') {
    return { type: 'data', chunk: Buffer.from(raw.dataBase64, 'base64') };
  }
  return raw;
}

export function writeTerminalBrokerFrame(socket: net.Socket, frame: TerminalBrokerControlFrame): void {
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
