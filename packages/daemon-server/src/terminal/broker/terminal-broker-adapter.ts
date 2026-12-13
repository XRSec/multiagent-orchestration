/**
 * Purpose: Synchronous PtyManager-compatible delegation adapter backed by TerminalBrokerClient.
 * Context: Mirrors broker-hosted PTY sessions locally so REST/WS routes adopt surviving PTYs with zero contract changes.
 * Exports/Usage: Export TerminalBrokerAdapter and TerminalBrokerAdapterOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../contracts.ts, ../pty-manager.ts, ./terminal-broker-client.ts.
 */
import type { DaemonServiceFacade } from '../../contracts.ts';
import {
  clampTerminalDimensions,
  MAX_INPUT_CHUNK_BYTES,
  type CreateTerminalInput,
  type TerminalSessionInfo,
  type TerminalShellsResponse,
} from '../../contracts-terminal.ts';
import { TerminalReplayBuffer } from '../output-coalescer.ts';
import { createPtyError, resolveValidatedTerminalCwd } from '../pty-helpers.ts';
import type { TerminalSessionEvent, TerminalSessionListener } from '../pty-manager.ts';
import { resolveAvailableShells } from '../shell-resolver.ts';
import type { TerminalBrokerClient } from './terminal-broker-client.ts';

export interface TerminalBrokerAdapterOptions {
  readonly client: TerminalBrokerClient;
  readonly facade?: DaemonServiceFacade;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exitedRetentionMs?: number;
  readonly now?: () => number;
}

interface MirroredBrokerSession {
  info: TerminalSessionInfo;
  readonly replay: TerminalReplayBuffer;
  readonly listeners: Set<TerminalSessionListener>;
  brokerUnsub?: () => void;
}

const DEFAULT_EXITED_RETENTION_MS = 10 * 60 * 1000;

export class TerminalBrokerAdapter {
  readonly #client: TerminalBrokerClient;
  readonly #facade?: DaemonServiceFacade;
  readonly #platform: NodeJS.Platform;
  readonly #env: NodeJS.ProcessEnv;
  readonly #exitedRetentionMs: number;
  readonly #now: () => number;
  readonly #sessions = new Map<string, MirroredBrokerSession>();

  constructor(options: TerminalBrokerAdapterOptions) {
    this.#client = options.client;
    this.#facade = options.facade;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#exitedRetentionMs = options.exitedRetentionMs ?? DEFAULT_EXITED_RETENTION_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  get client(): TerminalBrokerClient {
    return this.#client;
  }

  async adoptExistingSessions(): Promise<number> {
    const sessions = await this.#client.listSessions();
    for (const info of sessions) {
      await this.#attachAndMirror(info.id, info);
    }
    return sessions.length;
  }

  getShells(): TerminalShellsResponse {
    return resolveAvailableShells({ platform: this.#platform, env: this.#env });
  }

  listSessions(conversationId?: string): TerminalSessionInfo[] {
    this.reapExpiredExited();
    const out: TerminalSessionInfo[] = [];
    for (const record of this.#sessions.values()) {
      if (conversationId && record.info.conversationId !== conversationId) continue;
      out.push({ ...record.info });
    }
    return out;
  }

  getSession(id: string): TerminalSessionInfo | undefined {
    const record = this.#sessions.get(id);
    return record ? { ...record.info } : undefined;
  }

  getReplayBuffer(id: string): Buffer {
    const record = this.#sessions.get(id);
    return record ? record.replay.snapshot() : Buffer.alloc(0);
  }

  async createSession(input: CreateTerminalInput): Promise<TerminalSessionInfo> {
    const validatedInput = this.#facade
      ? { ...input, cwd: await resolveValidatedTerminalCwd(input.conversationId, input.cwd, this.#facade) }
      : input;
    const session = await this.#client.spawnSession(validatedInput);
    const mirrored = await this.#attachAndMirror(session.id, session);
    return { ...mirrored.info };
  }

  async restartSession(id: string): Promise<TerminalSessionInfo> {
    this.#requireSession(id);
    const session = await this.#client.restartSession(id);
    const record = this.#sessions.get(id);
    if (record) record.info = { ...session };
    return { ...session };
  }

  write(id: string, data: string | Buffer): void {
    const record = this.#requireSession(id);
    if (record.info.status !== 'running') {
      throw createPtyError(409, 'TERMINAL_EXITED', 'Cannot write to an exited terminal session.');
    }
    const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    if (bytes > MAX_INPUT_CHUNK_BYTES) {
      throw createPtyError(413, 'INPUT_TOO_LARGE', `Input chunk exceeds ${MAX_INPUT_CHUNK_BYTES} byte limit.`);
    }
    if (bytes === 0) return;
    void this.#client.write(id, data).catch(() => {});
  }

  resize(id: string, cols: number, rows: number): TerminalSessionInfo {
    const record = this.#requireSession(id);
    const clamped = clampTerminalDimensions(cols, rows);
    record.info = { ...record.info, cols: clamped.cols, rows: clamped.rows };
    if (record.info.status === 'running') {
      void this.#client.resize(id, clamped.cols, clamped.rows).catch(() => {});
    }
    return { ...record.info };
  }

  killSession(id: string): boolean {
    const record = this.#sessions.get(id);
    if (!record) return false;
    record.brokerUnsub?.();
    record.listeners.clear();
    this.#sessions.delete(id);
    void this.#client.killSession(id).catch(() => {});
    return true;
  }

  killByConversation(conversationId: string): number {
    let killed = 0;
    for (const [id, record] of this.#sessions.entries()) {
      if (record.info.conversationId !== conversationId) continue;
      record.brokerUnsub?.();
      record.listeners.clear();
      this.#sessions.delete(id);
      killed += 1;
    }
    if (killed > 0) void this.#client.killByConversation(conversationId).catch(() => {});
    return killed;
  }

  subscribeSession(id: string, listener: TerminalSessionListener): () => void {
    const record = this.#requireSession(id);
    record.listeners.add(listener);
    return () => { record.listeners.delete(listener); };
  }

  reapExpiredExited(): number {
    const cutoff = this.#now() - this.#exitedRetentionMs;
    let reaped = 0;
    for (const [id, record] of this.#sessions.entries()) {
      if (record.info.status !== 'exited' || !record.info.exitedAt) continue;
      if (Date.parse(record.info.exitedAt) <= cutoff) {
        record.brokerUnsub?.();
        record.listeners.clear();
        this.#sessions.delete(id);
        reaped += 1;
      }
    }
    return reaped;
  }

  disposeClientOnly(): void {
    for (const record of this.#sessions.values()) {
      record.brokerUnsub?.();
      record.listeners.clear();
    }
    this.#sessions.clear();
    void this.#client.closeClientOnly().catch(() => {});
  }

  async shutdownBroker(options: { killSessions?: boolean } = {}): Promise<void> {
    for (const record of this.#sessions.values()) {
      record.brokerUnsub?.();
      record.listeners.clear();
    }
    this.#sessions.clear();
    await this.#client.shutdownBroker(options);
  }

  async #attachAndMirror(id: string, fallbackInfo: TerminalSessionInfo): Promise<MirroredBrokerSession> {
    let record = this.#sessions.get(id);
    if (!record) {
      record = {
        info: { ...fallbackInfo },
        replay: new TerminalReplayBuffer(),
        listeners: new Set(),
      };
      this.#sessions.set(id, record);
    }
    if (!record.brokerUnsub) {
      const attached = await this.#client.attachSession(id, (ev) => this.#applyBrokerEvent(id, ev));
      record.info = { ...attached.session };
      record.replay.clear();
      if (attached.replay.byteLength > 0) record.replay.append(attached.replay);
      record.brokerUnsub = attached.unsubscribe;
    }
    return record;
  }

  #applyBrokerEvent(id: string, event: TerminalSessionEvent): void {
    const record = this.#sessions.get(id);
    if (!record) return;
    if (event.type === 'data') {
      record.replay.append(event.chunk);
    } else if (event.type === 'title') {
      record.info = { ...record.info, title: event.title };
    } else if (event.type === 'cwd') {
      record.info = { ...record.info, liveCwd: event.cwd };
    } else if (event.type === 'progress') {
      record.info = { ...record.info, progress: event.progress };
    } else if (event.type === 'exit') {
      record.info = { ...record.info, status: 'exited', pid: null, exitCode: event.code, exitSignal: event.signal, exitedAt: event.exitedAt };
    } else if (event.type === 'restarted') {
      record.replay.clear();
      record.info = { ...event.session };
    }
    for (const listener of [...record.listeners]) {
      try { listener(event); } catch { /* Isolate subscriber errors. */ }
    }
  }

  #requireSession(id: string): MirroredBrokerSession {
    const record = this.#sessions.get(id);
    if (!record) throw createPtyError(404, 'NOT_FOUND', `Terminal session not found: ${id}`);
    return record;
  }
}
